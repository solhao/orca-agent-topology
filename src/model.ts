import type {
  AgentRecord,
  NodeKind,
  ProjectRecord,
  RawAgentState,
  RawWorkspaceState,
  SessionTimelineItem,
  TimelineEvent,
  TopologySnapshot,
  VisualState,
  WorkspaceRecord
} from './protocol.ts'

export type NodeFilter = 'all' | 'working' | 'attention' | 'done'
export type TimelineDensity = 'brief' | 'steps' | 'chat'

export type TimelineRenderEntry =
  | { kind: 'item'; item: SessionTimelineItem }
  | {
      kind: 'step-group'
      id: string
      timestamp: number
      steps: SessionTimelineItem[]
      summary: string
      hasFailure: boolean
      isRunning: boolean
    }

export interface BuildOptions {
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
  layer: 0 | 1 | 2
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
}

export interface ColumnGroup {
  key: string
  parentId: string | null
  label: string | null
  nodes: TopologyNode[]
}

export interface TopologyEdge {
  id: string
  fromId: string
  toId: string
  kind: 'project-workspace' | 'workspace-agent'
  isHistory: boolean
}

export interface TreeRow {
  node: TopologyNode
  depth: number
  hasChildren: boolean
  isContext: boolean
}

export interface TopologyGraph {
  nodes: TopologyNode[]
  nodeById: Map<string, TopologyNode>
  childrenById: Map<string, TopologyNode[]>
  columns: [ColumnGroup[], ColumnGroup[], ColumnGroup[]]
  edges: TopologyEdge[]
  contextIds: Set<string>
  treeRows: TreeRow[]
  hiddenWorkspaceCount: number
  activeOnlyFallback: boolean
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
  if (state === 'done') return '已完成'
  if (state === 'history') return '历史会话'
  return '空闲'
}

export function rawStateLabel(raw: RawAgentState | RawWorkspaceState | null): string | null {
  switch (raw) {
    case 'working':
      return 'working'
    case 'blocked':
      return 'blocked'
    case 'waiting':
      return 'waiting'
    case 'done':
      return 'done'
    case 'permission':
      return 'permission'
    case 'active':
      return 'active'
    case 'inactive':
      return 'inactive'
    default:
      return null
  }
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
  if (counts.done > 0) parts.push(`${counts.done} 已完`)
  if (parts.length === 0 && counts.history > 0) parts.push(`${counts.history} 历史`)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function buildTopologyGraph(snapshot: TopologySnapshot, options: BuildOptions): TopologyGraph {
  const visibleAgents = snapshot.agents.filter((agent) => options.includeHistory || !agent.isHistoryOnly)
  const agentsByWorkspace = new Map<string, AgentRecord[]>()
  for (const agent of visibleAgents) {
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

  const isWorkspaceActive = (ws: WorkspaceRecord): boolean => {
    const agents = agentsByWorkspace.get(ws.id)
    if (agents && agents.length > 0) return true
    if (ws.focused) return true
    if (ws.unread) return true
    if (ws.terminalCount > 0) return true
    return ws.rawState !== 'inactive'
  }

  let retainedWorkspaces = snapshot.workspaces
  let hiddenWorkspaceCount = 0
  let activeOnlyFallback = false
  if (options.activeOnly && snapshot.workspaces.length > 0) {
    const activeList = snapshot.workspaces.filter(isWorkspaceActive)
    if (activeList.length > 0) {
      hiddenWorkspaceCount = snapshot.workspaces.length - activeList.length
      retainedWorkspaces = activeList
    } else {
      activeOnlyFallback = true
    }
  }

  const workspacesByProject = new Map<string, WorkspaceRecord[]>()
  for (const ws of retainedWorkspaces) {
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
        name: ws.projectName || pathBasename(ws.path) || '未归属项目',
        kind: ws.kind === 'worktree' ? 'git' : 'folder',
        hostId: ws.hostId,
        path: ws.path,
        hidden: false
      })
    }
  }

  const sortedProjects = [...projectMap.values()]
    .filter((project) => {
      const children = workspacesByProject.get(project.id) ?? []
      if (children.length > 0) return true
      return !options.activeOnly && !project.hidden
    })
    .sort((a, b) => {
      const byName = compareStrings(a.name, b.name)
      return byName !== 0 ? byName : compareStrings(a.id, b.id)
    })

  const allNodes: TopologyNode[] = []
  const nodeById = new Map<string, TopologyNode>()
  const childrenById = new Map<string, TopologyNode[]>()

  const pushNode = (node: TopologyNode): void => {
    allNodes.push(node)
    nodeById.set(node.id, node)
    if (node.parentId) {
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

    const workspaceNodes: TopologyNode[] = []
    const agentNodesByWs = new Map<string, TopologyNode[]>()

    for (const ws of childWorkspaces) {
      const wsNodeId = `workspace:${ws.id}`
      const wsAgents = agentsByWorkspace.get(ws.id) ?? []
      const wsCounts = emptyCounts()
      let wsState = normalizeWorkspaceState(ws.rawState)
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
          parentId: wsNodeId,
          layer: 2,
          title: agent.title,
          subtitle: agent.taskTitle ?? agent.latestSummary ?? (agent.isHistoryOnly ? '历史会话' : null),
          state: agent.state,
          rawState: agent.rawState,
          focused: ws.focused && agent.isLive,
          isFocusedSession: agent.isFocusedSession,
          unread: false,
          isHistoryOnly: agent.isHistoryOnly,
          roleLabel: agent.isHistoryOnly ? '历史' : '分身',
          engineLabel: formatAgentKind(agent.agentKind),
          modelLabel: shortModelName(agent.modelName),
          branch: agent.branch ?? ws.branch,
          path: ws.path,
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

      workspaceNodes.push({
        id: wsNodeId,
        kind: 'workspace',
        parentId: projectNodeId,
        layer: 1,
        title: ws.name,
        subtitle: wsSubtitle,
        state: wsState,
        rawState: ws.rawState,
        focused: ws.focused,
        isFocusedSession: false,
        unread: ws.unread,
        isHistoryOnly: false,
        roleLabel: ws.kind === 'worktree' ? '工作树' : '文件夹',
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
      agentNodesByWs.set(wsNodeId, builtAgents)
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
      roleLabel: project.kind === 'git' ? 'Git 项目' : '本地目录',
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

    for (const wsNode of workspaceNodes) {
      pushNode(wsNode)
      for (const agentNode of agentNodesByWs.get(wsNode.id) ?? []) {
        pushNode(agentNode)
      }
    }
  }

  // Apply state filter while keeping ancestor context nodes intact.
  const keptIds = new Set<string>()
  const contextIds = new Set<string>()

  if (options.filter === 'all') {
    for (const node of allNodes) keptIds.add(node.id)
  } else {
    const matchesFilter = (node: TopologyNode): boolean => {
      if (node.isHistoryOnly) return false
      if (node.kind === 'agent') return node.state === options.filter
      if (node.kind === 'workspace') {
        const children = childrenById.get(node.id) ?? []
        if (children.some((child) => !child.isHistoryOnly)) return false
        return node.state === options.filter
      }
      return false
    }

    const directMatchIds = new Set<string>()
    for (const node of allNodes) {
      if (matchesFilter(node)) {
        directMatchIds.add(node.id)
        keptIds.add(node.id)
      }
    }

    for (const matchId of directMatchIds) {
      let cursor = nodeById.get(matchId)?.parentId ?? null
      while (cursor) {
        keptIds.add(cursor)
        if (!directMatchIds.has(cursor)) {
          contextIds.add(cursor)
        }
        cursor = nodeById.get(cursor)?.parentId ?? null
      }
    }
  }

  const filteredNodes = allNodes.filter((node) => keptIds.has(node.id))
  const filteredById = new Map<string, TopologyNode>()
  const filteredChildrenById = new Map<string, TopologyNode[]>()
  for (const node of filteredNodes) {
    filteredById.set(node.id, node)
    if (node.parentId && keptIds.has(node.parentId)) {
      const list = filteredChildrenById.get(node.parentId)
      if (list) list.push(node)
      else filteredChildrenById.set(node.parentId, [node])
    }
  }

  const columns: [ColumnGroup[], ColumnGroup[], ColumnGroup[]] = [[], [], []]
  const rootProjects = filteredNodes.filter((node) => node.layer === 0)
  if (rootProjects.length > 0) {
    columns[0].push({ key: 'projects', parentId: null, label: null, nodes: rootProjects })
  }

  for (const projectNode of rootProjects) {
    const wsChildren = filteredChildrenById.get(projectNode.id) ?? []
    if (wsChildren.length > 0) {
      columns[1].push({
        key: `ws-of:${projectNode.id}`,
        parentId: projectNode.id,
        label: projectNode.title,
        nodes: wsChildren
      })
    }
    for (const wsNode of wsChildren) {
      const agentChildren = filteredChildrenById.get(wsNode.id) ?? []
      if (agentChildren.length > 0) {
        columns[2].push({
          key: `agents-of:${wsNode.id}`,
          parentId: wsNode.id,
          label: wsNode.title,
          nodes: agentChildren
        })
      }
    }
  }

  const edges: TopologyEdge[] = []
  for (const node of filteredNodes) {
    if (!node.parentId || !filteredById.has(node.parentId)) continue
    edges.push({
      id: `${node.parentId}->${node.id}`,
      fromId: node.parentId,
      toId: node.id,
      kind: node.layer === 1 ? 'project-workspace' : 'workspace-agent',
      isHistory: node.isHistoryOnly
    })
  }

  const treeRows: TreeRow[] = []
  const visitTree = (node: TopologyNode, depth: number): void => {
    const children = filteredChildrenById.get(node.id) ?? []
    treeRows.push({
      node,
      depth,
      hasChildren: children.length > 0,
      isContext: contextIds.has(node.id)
    })
    for (const child of children) {
      visitTree(child, depth + 1)
    }
  }
  for (const projectNode of rootProjects) {
    visitTree(projectNode, 0)
  }

  return {
    nodes: filteredNodes,
    nodeById: filteredById,
    childrenById: filteredChildrenById,
    columns,
    edges,
    contextIds,
    treeRows,
    hiddenWorkspaceCount,
    activeOnlyFallback
  }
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
  if (focusedWorkspaceId) {
    const wsNodeId = `workspace:${focusedWorkspaceId}`
    const wsAgents = (graph.childrenById.get(wsNodeId) ?? []).filter((node) => !node.isHistoryOnly)
    const attention = wsAgents.find((node) => node.state === 'attention')
    if (attention) return attention.id
    const working = wsAgents.find((node) => node.state === 'working')
    if (working) return working.id
    if (wsAgents[0]) return wsAgents[0].id
    if (graph.nodeById.has(wsNodeId)) return wsNodeId
  }
  return null
}

export function resolveDefaultSelection(
  graph: TopologyGraph,
  previousId: string | null,
  focusedWorkspaceId: string | null = null,
  focusedAgentId: string | null = null
): string | null {
  if (previousId && graph.nodeById.has(previousId)) {
    return previousId
  }
  const focusedTarget = resolveFocusSelection(graph, focusedWorkspaceId, focusedAgentId)
  if (focusedTarget) return focusedTarget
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

export function collectLineageIds(graph: TopologyGraph, selectedId: string | null): Set<string> {
  const ids = new Set<string>()
  if (!selectedId || !graph.nodeById.has(selectedId)) return ids
  ids.add(selectedId)

  let parent = graph.nodeById.get(selectedId)?.parentId ?? null
  while (parent) {
    ids.add(parent)
    parent = graph.nodeById.get(parent)?.parentId ?? null
  }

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

export function computeEdgePath(from: RectBox, to: RectBox): string {
  const startX = from.x + from.w
  const startY = from.y + from.h / 2
  const endX = to.x
  const endY = to.y + to.h / 2
  const span = Math.max(24, Math.abs(endX - startX))
  const curveOffset = Math.min(span * 0.48, 84)
  const c1x = startX + curveOffset
  const c2x = endX - curveOffset
  return `M ${startX.toFixed(1)} ${startY.toFixed(1)} C ${c1x.toFixed(1)} ${startY.toFixed(1)}, ${c2x.toFixed(1)} ${endY.toFixed(1)}, ${endX.toFixed(1)} ${endY.toFixed(1)}`
}

export function navigateGraphKey(graph: TopologyGraph, currentId: string | null, key: string): string | null {
  if (graph.nodes.length === 0) return null
  const current = currentId ? graph.nodeById.get(currentId) : undefined
  if (!current) return graph.nodes[0]?.id ?? null

  const layerNodes = graph.columns[current.layer].flatMap((group) => group.nodes)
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
    return current.parentId
  }
  if (key === 'ArrowRight') {
    const children = graph.childrenById.get(current.id) ?? []
    return children[0]?.id ?? null
  }
  if (key === 'Home') {
    return layerNodes[0]?.id ?? null
  }
  if (key === 'End') {
    return layerNodes[layerNodes.length - 1]?.id ?? null
  }
  return null
}

export function eventsForNode(
  snapshot: TopologySnapshot,
  node: TopologyNode,
  density: TimelineDensity
): TimelineEvent[] {
  const childAgents =
    node.kind === 'workspace' && node.workspace
      ? snapshot.agents.filter((agent) => agent.workspaceId === node.workspace!.id)
      : node.kind === 'project' && node.project
        ? snapshot.agents.filter((agent) => agent.projectId === node.project!.id)
        : []
  const agentIds = new Set(childAgents.map((agent) => agent.id))
  const sessionIds = new Set(childAgents.flatMap((agent) => (agent.sessionId ? [agent.sessionId] : [])))
  const terminalIds = new Set(childAgents.flatMap((agent) => (agent.terminalId ? [agent.terminalId] : [])))
  const paneKeys = new Set(childAgents.flatMap((agent) => (agent.paneKey ? [agent.paneKey] : [])))

  const matchesAnyChild = (event: TimelineEvent): boolean =>
    agentIds.has(event.agentId) ||
    (event.sessionId !== null && sessionIds.has(event.sessionId)) ||
    (event.terminalId !== null && terminalIds.has(event.terminalId)) ||
    (event.paneKey !== null && paneKeys.has(event.paneKey))

  const matched = snapshot.timeline.filter((event) => {
    if (density === 'chat') return false
    if (density === 'brief' && !event.significant) return false
    if (node.kind === 'agent' && node.agent) {
      if (event.agentId === node.agent.id) return true
      if (node.agent.sessionId && event.sessionId === node.agent.sessionId) return true
      if (node.agent.terminalId && event.terminalId === node.agent.terminalId) return true
      if (node.agent.paneKey && event.paneKey === node.agent.paneKey) return true
      return false
    }
    if (node.kind === 'workspace' && node.workspace) {
      return event.workspaceId === node.workspace.id || matchesAnyChild(event)
    }
    if (node.kind === 'project' && node.project) {
      return event.projectId === node.project.id || matchesAnyChild(event)
    }
    return false
  })
  return matched.sort((a, b) => a.timestamp - b.timestamp || compareStrings(a.id, b.id))
}

export function groupSessionTimeline(
  items: readonly SessionTimelineItem[],
  density: TimelineDensity
): TimelineRenderEntry[] {
  if (density === 'chat') {
    return items
      .filter(
        (item) =>
          item.kind === 'user' ||
          item.kind === 'assistant' ||
          item.kind === 'question' ||
          item.kind === 'approval'
      )
      .map((item) => ({ kind: 'item', item }))
  }

  if (density === 'steps') {
    return items.map((item) => ({ kind: 'item', item }))
  }

  const entries: TimelineRenderEntry[] = []
  let buffer: SessionTimelineItem[] = []

  const flushBuffer = (): void => {
    if (buffer.length === 0) return
    const failedSteps = buffer.filter((step) => step.status === 'failed')
    const runningStep = [...buffer].reverse().find((step) => step.status === 'running')
    const hasFailure = failedSteps.length > 0
    const isRunning = runningStep !== undefined
    const last = buffer[buffer.length - 1]!

    let summary: string
    if (buffer.length === 1) {
      const only = buffer[0]!
      if (isRunning) summary = `正在执行：${only.title}`
      else if (hasFailure) summary = `执行失败：${only.title}`
      else summary = `1 步操作：${only.title}`
    } else if (isRunning && runningStep) {
      summary = `正在执行（第 ${buffer.length} 步）：${runningStep.title}`
    } else if (hasFailure) {
      const firstFailed = failedSteps[failedSteps.length - 1]!
      summary = `${buffer.length} 步操作（${failedSteps.length} 步失败）：${firstFailed.title}`
    } else {
      const previewTitles: string[] = []
      for (const step of buffer) {
        if (previewTitles.length < 2 && !previewTitles.includes(step.title)) {
          previewTitles.push(step.title)
        }
      }
      const suffix = buffer.length > previewTitles.length ? ' 等' : ''
      summary = `已完成 ${buffer.length} 步：${previewTitles.join(' · ')}${suffix}`
    }

    entries.push({
      kind: 'step-group',
      id: `grp:${buffer[0]!.id}`,
      timestamp: last.timestamp,
      steps: buffer,
      summary,
      hasFailure,
      isRunning
    })
    buffer = []
  }

  for (const item of items) {
    if (item.kind === 'tool' || item.kind === 'diff') {
      buffer.push(item)
    } else {
      flushBuffer()
      entries.push({ kind: 'item', item })
    }
  }
  flushBuffer()
  return entries
}
