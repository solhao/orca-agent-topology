import { localWorkspaceFor } from './agents.ts'
import type { ChatTab, SessionRecordMeta } from './local-focus.ts'
import type { AgentRecord, WorkspaceRecord } from './protocol.ts'

export function isThreadHome(ws: { kind: string; id: string; projectId?: string | null;
  project?: string | null; path: string; hostId: string | null }, homes: Set<string>): boolean {
  if (ws.kind !== 'folder' || ws.projectId || ws.project) return false
  if ((!ws.hostId || ws.hostId === 'local') && homes.has(ws.id)) return true
  // No DB access on a paired host. Only recognize the exact managed folder
  // layout and folder key together, never an arbitrary UUID or display name.
  const match = /(?:^|\/)\.orca\/threads\/([a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})\/?$/i.exec(ws.path.replaceAll('\\', '/'))
  return !!match && ws.id === 'folder:' + match[1]
}

interface Binding {
  tab: ChatTab
  ws: WorkspaceRecord
  meta: SessionRecordMeta
}

function chatId(session: string): string {
  return JSON.stringify(['chat', 'local', session])
}

function chatTitle({ tab, meta }: Binding): string | null {
  if (tab.custom) return tab.title
  // A native chat may still carry its launch label after Orca named it.
  return meta.name ?? tab.title
}

function openAgent({ tab, ws, meta }: Binding, now: number): AgentRecord {
  const turn = meta.turn
  return {
    id: chatId(tab.session), tabState: true, workspaceId: ws.id, projectId: ws.projectId, agentKind: meta.provider,
    title: chatTitle({ tab, ws, meta }) ?? meta.lastPrompt ?? '新会话',
    sessionId: meta.nativeSessionId ?? tab.session, orcaSessionId: tab.session,
    modelName: meta.modelName, effort: meta.effort, branch: ws.branch,
    state: turn?.state ?? 'idle', rawState: turn?.state ?? null, outcome: turn?.outcome ?? null,
    stateStartedAt: turn?.at ?? null, updatedAt: turn?.at ?? meta.createdAt, createdAt: meta.createdAt,
    firstSeenAt: meta.createdAt ?? turn?.at ?? now, isLive: true, isHistoryOnly: false,
    isFocusedSession: false, terminalId: null, paneKey: null, latestSummary: null, taskTitle: null,
    messageCount: null, totalTokens: null
  }
}

// Workspace is placement, not identity. Keep the host directory's scoped
// terminal keys unless we can prove the exact Orca session and local owner.
export function bindChats(
  agents: AgentRecord[], workspaces: WorkspaceRecord[], tabs: ChatTab[],
  metadata: Map<string, SessionRecordMeta>, now: number
): AgentRecord[] {
  const open = new Map<string, Binding>()
  for (const tab of tabs) {
    const meta = metadata.get(tab.session)
    if (!meta || meta.orcaSessionId !== tab.session || meta.location?.executionHostId !== 'local' ||
        meta.location.workspaceId !== tab.worktreeId) continue
    const ws = localWorkspaceFor(workspaces, tab.worktreeId)
    if (ws) open.set(tab.session, { tab, ws, meta })
  }

  // An open chat can also arrive as a bare status row (no session,
  // terminal or task). Suppress only a one-to-one duplicate projection;
  // never use a timestamp to assign an identity, focus or journal access.
  const stamp = (ws: string, provider: string, state: string, at: number) =>
    JSON.stringify([ws, provider, state, at])
  const projections = new Map<string, Binding | null>()
  for (const binding of open.values()) {
    const { provider, turn } = binding.meta
    if (!provider || !turn || turn.at <= 0) continue
    const key = stamp(binding.ws.id, provider, turn.state, turn.at)
    projections.set(key, projections.has(key) ? null : binding)
  }
  const duplicates = new Map<string, AgentRecord | null>()
  for (const a of agents) {
    if (a.sessionId || a.orcaSessionId || a.terminalId || a.taskTitle || !a.agentKind || !a.rawState || !a.stateStartedAt) continue
    const key = stamp(a.workspaceId, a.agentKind, a.rawState, a.stateStartedAt)
    const binding = projections.get(key)
    if (!binding || (a.paneKey && !a.paneKey.startsWith('structured-agent-session-' + binding.tab.session + ':'))) continue
    duplicates.set(key, duplicates.has(key) ? null : a)
  }
  const shadows = new Set(duplicates.values())
  const result = new Map<string, AgentRecord>()
  for (const agent of agents) {
    if (shadows.has(agent)) continue
    const key = agent.orcaSessionId ?? agent.sessionId
    const meta = key ? metadata.get(key) : undefined
    if (!meta || (agent.orcaSessionId && agent.orcaSessionId !== meta.orcaSessionId)) {
      result.set(agent.id, agent)
      continue
    }
    const binding = open.get(meta.orcaSessionId)
    const historyId = meta.location ? 'history:' + meta.location.workspaceId : null
    const historyOwner = historyId ? workspaces.find(ws => ws.historyOnly && ws.id === historyId) : undefined
    const owner = historyOwner ?? localWorkspaceFor(workspaces, meta.location?.workspaceId)
    if (meta.location && (meta.location.executionHostId !== 'local' ||
        (owner ? owner.id !== agent.workspaceId : historyId !== agent.workspaceId))) {
      // A moved chat can still appear in the old host/history snapshot.
      // Never rebind an unrelated terminal to another workspace's transcript.
      if (binding && (!agent.terminalId || agent.isHistoryOnly)) continue
      agent.sessionId = agent.orcaSessionId = null
      result.set(agent.id, agent)
      continue
    }
    agent.orcaSessionId = meta.orcaSessionId
    agent.modelName = meta.modelName
    agent.effort = meta.effort
    if (meta.location) agent.id = chatId(meta.orcaSessionId)
    if (binding) {
      const chat = openAgent(binding, now)
      agent.title = chatTitle(binding) ?? agent.title
      if (agent.isHistoryOnly || (!agent.rawState && chat.rawState) ||
          (chat.stateStartedAt !== null && chat.stateStartedAt > (agent.stateStartedAt ?? 0) && agent.state !== 'attention')) {
        agent.tabState = true
        agent.state = chat.state
        agent.rawState = chat.rawState
        agent.stateStartedAt = chat.stateStartedAt
        agent.updatedAt = chat.updatedAt
        agent.outcome = chat.outcome
      }
      if (agent.state === 'done' && chat.state === 'done') agent.outcome ??= chat.outcome
      agent.firstSeenAt = meta.createdAt ?? agent.firstSeenAt
      agent.isLive = true
      agent.isHistoryOnly = false
    }
    if (agent.title !== meta.lastPrompt) agent.latestSummary = meta.lastPrompt
    const prev = result.get(agent.id)
    if (!prev || (!prev.isLive && agent.isLive)) result.set(agent.id, agent)
  }
  for (const binding of open.values()) {
    const id = chatId(binding.tab.session)
    if (result.has(id)) continue
    const agent = openAgent(binding, now)
    result.set(id, agent)
  }
  return [...result.values()]
}
