// Shared read-only panel <-> worker contract for 分身实况 (Agent Topology).

export type VisualState = 'attention' | 'working' | 'done' | 'idle' | 'history'
export type RawAgentState = 'working' | 'blocked' | 'waiting' | 'done'
export type RawWorkspaceState = 'working' | 'permission' | 'done' | 'active' | 'inactive'
export type NodeKind = 'project' | 'workspace' | 'agent'

export interface ProjectRecord {
  id: string
  name: string
  kind: 'git' | 'folder'
  hostId: string | null
  path: string
  hidden: boolean
}

export interface WorkspaceRecord {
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

export interface AgentRecord {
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

export type SessionItemKind =
  | 'user'
  | 'assistant'
  | 'tool'
  | 'diff'
  | 'question'
  | 'approval'
  | 'status'

export type StepExecutionStatus = 'running' | 'completed' | 'failed' | 'pending'

export interface SessionTimelineItem {
  id: string
  timestamp: number
  kind: SessionItemKind
  title: string
  text: string | null
  toolName: string | null
  status: StepExecutionStatus | null
  durationMs: number | null
  exitCode: number | null
  filePath: string | null
}

export interface SessionDetailRequest {
  agentId: string
  sessionId: string | null
  orcaSessionId: string | null
}

export interface SessionDetailResponse {
  agentId: string
  sessionId: string | null
  orcaSessionId: string | null
  source: 'journal' | 'status-only'
  modelName: string | null
  effort: string | null
  lastPrompt: string | null
  items: SessionTimelineItem[]
}

declare module 'orca' {
  interface PluginRequests {
    /** Fetches the latest read-only project/workspace/agent topology and observed timeline. */
    'topology.snapshot': { output: TopologySnapshot }
    /** Fetches rich read-only timeline (messages, tool calls, diffs) for one selected agent session. */
    'session.detail': { input: SessionDetailRequest; output: SessionDetailResponse }
  }
  interface PluginPanelEvents {
    /** Pushed to open panels whenever workspaces or live agent states change. */
    'topology.updated': { snapshot: TopologySnapshot }
  }
}
