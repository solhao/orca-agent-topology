// Shared read-only panel <-> worker contract for agent 实况 (Agent Topology).

export type VisualState = 'attention' | 'working' | 'done' | 'idle' | 'history'
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type RawWorkspaceState = 'working' | 'permission' | 'done' | 'active' | 'inactive'
export type NodeKind = 'project' | 'workspace' | 'agent' | 'subagent'

export interface SubagentRef {
  id: string
  epoch: string
}

export interface SubagentRecord extends SubagentRef {
  label: string
  state: 'working' | 'blocked' | 'waiting' | 'completed' | 'idle' | 'failed' | 'stopped' | 'unverifiable'
  startedAt: number
  settledAt: number | null
  model: string | null
  effort: string | null
  tokens: number | null
}

export interface ProjectRecord {
  threadGroup?: boolean
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden: boolean
}

export interface WorkspaceRecord {
  threadHome?: boolean
  historyOnly?: boolean
  id: string
  projectId: string
  projectName: string
  kind: 'worktree' | 'folder'
  name: string
  path: string
  branch: string | null
  hostId: string | null
  focused: boolean
  rawState: RawWorkspaceState
  unread: boolean
  terminalCount: number
  lastActivityAt: number | null
}

export interface TurnInfo {
  startedAt: number
  endedAt: number | null
  durationMs: number | null
  outcome: string | null
  tool: string | null
}

export interface AgentRecord {
  turn?: TurnInfo
  tabState?: boolean
  id: string
  workspaceId: string
  projectId: string
  title: string
  agentKind: string | null
  modelName: string | null
  effort: string | null
  latestSummary: string | null
  terminalId: string | null
  paneKey: string | null
  sessionId: string | null
  orcaSessionId: string | null
  branch: string | null
  state: VisualState
  rawState: RawAgentState | null
  outcome: string | null
  stateStartedAt: number | null
  updatedAt: number | null
  createdAt: number | null
  taskTitle: string | null
  messageCount: number | null
  totalTokens: number | null
  isLive: boolean
  isHistoryOnly: boolean
  isFocusedSession: boolean
  firstSeenAt: number
  subagents?: SubagentRecord[]
}

export interface TimelineEvent {
  id: string
  timestamp: number
  agentId: string
  agentTitle: string
  agentKind: string | null
  workspaceId: string | null
  projectId: string | null
  terminalId: string | null
  paneKey: string | null
  sessionId: string | null
  state: VisualState
  rawState: RawAgentState
  previousState: VisualState | null
  durationMs: number | null
  outcome: string | null
  significant: boolean
}

export interface SnapshotCounts {
  working: number
  attention: number
  done: number
  history: number
  projects: number
  workspaces: number
  liveAgents: number
}

export interface TopologySnapshot {
  generatedAt: number
  focusedWorkspaceId: string | null
  focusedAgentId: string | null
  projects: ProjectRecord[]
  workspaces: WorkspaceRecord[]
  agents: AgentRecord[]
  timeline: TimelineEvent[]
  counts: SnapshotCounts
  warnings: string[]
}

export interface SessionTimelineItem {
  id: string
  timestamp: number
  kind: 'user' | 'assistant' | 'tool' | 'summary' | 'failure'
  ordinal?: number
  text: string
  truncated: boolean
}

export interface SessionDetailRequest {
  child?: SubagentRef
  before?: number
  agentId: string
  sessionId: string | null
  orcaSessionId: string | null
}

export interface SessionDetailResponse {
  before?: number
  agentId: string
  sessionId: string | null
  orcaSessionId: string | null
  source: 'journal' | 'status-only'
  modelName: string | null
  effort: string | null
  items: SessionTimelineItem[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetches the latest read-only project/workspace/agent topology and observed timeline. */
    'topology.snapshot': { output: TopologySnapshot }
    /** Visible-panel reconciliation: null when the caller is already up to date. */
    'topology.sync': { input: { since: number }; output: TopologySnapshot | null }
    /** Fetches visible user and assistant messages for one agent in the current snapshot. */
    'session.detail': { input: SessionDetailRequest; output: SessionDetailResponse }
  }
  interface PluginPanelEvents {
    'topology.invalidated': Record<string, never>
    /** Pushed to open panels whenever workspaces or live agent states change. */
    'topology.updated': { snapshot: TopologySnapshot }
  }
}
