import type { HostResult, PluginEvents } from 'orca/host'
import type { LocalFocusInfo } from './local-focus.ts'
import { formatAgentKind, normalizeAgentState } from './model.ts'
import type { AgentRecord, TimelineEvent, WorkspaceRecord } from './protocol.ts'

export type ListedAgent = HostResult<'agents.list'>['agents'][number]
export type SessionEntry = HostResult<'agent.listSessions'>['sessions'][number]
type StatusChange = PluginEvents['agent.status.changed']
type Observation = TimelineEvent & { stateStartedAt: number }

interface Sources {
  item?: ListedAgent
  observation?: Observation
  session?: SessionEntry
  index?: number
  sharedTerminal?: boolean
}

const MAX_HISTORY_TOTAL = 40
const MAX_HISTORY_PER_WORKSPACE = 5

function agentId(
  workspaceId: string | null,
  sessionId: string | null,
  terminalId: string | null,
  paneKey: string | null,
  index = 0
): string {
  // Pane and terminal ids may be reused. Scope identity to the workspace.
  const key = sessionId ? `session:${sessionId}` : terminalId ? `terminal:${terminalId}`
    : paneKey ? `pane:${paneKey}` : `anonymous:${index}`
  return JSON.stringify([workspaceId, key])
}

function sameOwner(previous: Observation, next: StatusChange, workspaceId: string | null): boolean {
  // A fresh turn without a session id may be a different agent in the same pane.
  if (previous.rawState === 'done' && (next.mainAgent?.state ?? next.state) !== 'done' && !next.sessionId) {
    return false
  }
  return !(previous.workspaceId && workspaceId && previous.workspaceId !== workspaceId) &&
    !(previous.sessionId && next.sessionId && previous.sessionId !== next.sessionId) &&
    !(previous.terminalId && next.terminalId && previous.terminalId !== next.terminalId)
}

// Lifecycle is per activated worker. Never use a display label to bind a
// conversation, nor infer an identity from a workspace alone.
export class AgentDirectory {
  private readonly observations = new Map<string, Observation>()
  private readonly firstSeen = new Map<string, number>()
  private current = new Map<string, AgentRecord>()
  private sequence = 0

  remember(events: readonly TimelineEvent[]): void {
    for (const event of events) {
      const id = agentId(event.workspaceId, event.sessionId, event.terminalId, event.paneKey)
      this.firstSeen.set(id, Math.min(event.timestamp, this.firstSeen.get(id) ?? Infinity))
    }
  }

  observedWorkspaces(): Set<string | null> {
    return new Set([...this.observations.values()].map(obs => obs.workspaceId))
  }

  // Only make the next set of valid panel requests visible after enrichment.
  commit(agents: AgentRecord[]): void {
    this.current = new Map(agents.map(agent => [agent.id, agent]))
  }

  get(id: string): AgentRecord | undefined {
    return this.current.get(id)
  }

  removeWorkspace(id: string): void {
    for (const [key, observation] of this.observations) {
      if (observation.workspaceId === id) this.observations.delete(key)
    }
    for (const [key, agent] of this.current) {
      if (agent.workspaceId === id) this.current.delete(key)
    }
  }

  observe(change: StatusChange, projects: ReadonlyMap<string, string>): TimelineEvent | null {
    const { paneKey } = change
    const owner = change.workspaceListId ?? change.workspaceId
    const prior = this.observations.get(paneKey)
    const timestamp = Number.isFinite(change.receivedAt) ? change.receivedAt : Date.now()
    if (prior && prior.timestamp > timestamp) return null
    const previous = prior && sameOwner(prior, change, owner) ? prior : null
    const workspaceId = owner ?? previous?.workspaceId ?? null
    const sessionId = change.sessionId ?? previous?.sessionId ?? null
    const terminalId = change.terminalId ?? previous?.terminalId ?? null
    const id = agentId(workspaceId, sessionId, terminalId, paneKey)
    const cached = this.current.get(id)
    const rawState = change.mainAgent?.state ?? change.state
    const state = normalizeAgentState(rawState)
    const outcome = change.mainAgent?.outcome ?? null
    const transitioned = previous?.rawState !== rawState
    const stateStartedAt = change.mainAgent?.stateStartedAt ??
      (!transitioned && previous ? previous.stateStartedAt : timestamp)
    const event: TimelineEvent = {
      id: `evt-${timestamp}-${++this.sequence}`,
      timestamp,
      agentId: id,
      agentTitle: change.title?.trim() || cached?.title || previous?.agentTitle || 'Agent 分身',
      agentKind: cached?.agentKind ?? previous?.agentKind ?? null,
      workspaceId,
      projectId: workspaceId ? projects.get(workspaceId) ?? null : null,
      terminalId,
      paneKey,
      sessionId,
      state,
      rawState,
      previousState: previous?.state ?? null,
      durationMs: previous && transitioned ? Math.max(0, timestamp - previous.stateStartedAt) : null,
      outcome,
      significant: transitioned || previous?.outcome !== outcome
    }
    this.observations.set(paneKey, { ...event, stateStartedAt })
    if (!this.firstSeen.has(id)) this.firstSeen.set(id, stateStartedAt)
    if (!event.significant && previous && timestamp - previous.timestamp < 2500) return null
    return event
  }

  merge(
    workspaces: readonly WorkspaceRecord[],
    listed: ReadonlyMap<string, ListedAgent[]>,
    sessions: readonly SessionEntry[],
    generatedAt: number
  ): AgentRecord[] {
    const byWorkspace = new Map(workspaces.map(ws => [ws.id, ws]))
    const history = new Map(sessions.map(session => [session.sessionId, session]))
    const agents = new Map<string, AgentRecord>()
    const matched = new Set<Observation>()
    const closed = (obs: Observation): boolean => {
      const session = obs.sessionId ? history.get(obs.sessionId) : undefined
      return !!session && session.workspaceId === obs.workspaceId && !session.running && session.updatedAt >= obs.timestamp
    }
    const bySession = new Map<string, Observation>()
    const byTerminal = new Map<string, Observation | null>()
    for (const observation of this.observations.values()) {
      const { sessionId, workspaceId, terminalId } = observation
      if (sessionId) {
        const key = agentId(workspaceId, sessionId, null, null)
        if ((bySession.get(key)?.timestamp ?? -Infinity) < observation.timestamp) bySession.set(key, observation)
      }
      if (workspaceId && terminalId) {
        const key = agentId(workspaceId, null, terminalId, null)
        // Several split panes may share a terminal. It is not sufficient
        // evidence for linking a conversation when there is more than one.
        byTerminal.set(key, byTerminal.has(key) ? null : observation)
      }
    }

    const add = (ws: WorkspaceRecord, sources: Sources) => {
      const { item, observation: obs, session: entry, index, sharedTerminal } = sources
      const sessionId = item?.sessionId ?? obs?.sessionId ?? entry?.sessionId ?? null
      const terminalId = item?.terminalId ?? obs?.terminalId ?? null
      const paneKey = obs?.paneKey ?? null
      const id = agentId(ws.id, sessionId, sharedTerminal ? null : terminalId, paneKey, index)
      if (agents.has(id)) return
      const candidate = entry ?? (sessionId ? history.get(sessionId) : undefined)
      const session = candidate && (!candidate.workspaceId || ws.id === candidate.workspaceId) ? candidate : null
      const agentKind = item?.agent ?? session?.agent ?? obs?.agentKind ?? null
      const isLive = Boolean(item || obs || session?.running)
      const newerEvent = obs && (!item || obs.stateStartedAt >= item.stateStartedAt) ? obs : null
      const rawState = newerEvent?.rawState ?? item?.state ?? null
      const stateStartedAt = newerEvent?.stateStartedAt ?? item?.stateStartedAt ??
        (isLive ? session?.updatedAt ?? null : null)
      const firstSeenAt = this.firstSeen.get(id) ?? session?.createdAt ?? stateStartedAt ?? session?.updatedAt ?? generatedAt
      this.firstSeen.set(id, firstSeenAt)
      const fallbackState = ws.rawState === 'permission' ? 'attention' : ws.rawState === 'working' ? 'working' : 'done'
      agents.set(id, {
        id,
        workspaceId: ws.id,
        projectId: ws.projectId,
        sessionId,
        terminalId,
        paneKey,
        agentKind,
        firstSeenAt,
        title: item?.title?.trim() || item?.task?.title?.trim() || session?.title.trim() ||
          obs?.agentTitle || formatAgentKind(agentKind) || 'Agent 分身',
        modelName: null,
        effort: null,
        latestSummary: null,
        orcaSessionId: null,
        branch: session?.branch ?? ws.branch,
        state: rawState ? normalizeAgentState(rawState) : isLive ? fallbackState : 'history',
        rawState,
        outcome: newerEvent?.outcome ?? null,
        stateStartedAt,
        updatedAt: Math.max(stateStartedAt ?? 0, session?.updatedAt ?? 0, obs?.timestamp ?? 0) || null,
        createdAt: session?.createdAt ?? null,
        taskTitle: item?.task?.title ?? null,
        messageCount: session?.messageCount ?? null,
        totalTokens: session?.totalTokens ?? null,
        isLive,
        isHistoryOnly: !isLive,
        isFocusedSession: false
      })
    }

    for (const ws of workspaces) {
      const items = listed.get(ws.id)
      if (!items) continue
      const terminalCounts = new Map<string, number>()
      for (const { terminalId } of items) {
        if (terminalId) terminalCounts.set(terminalId, (terminalCounts.get(terminalId) ?? 0) + 1)
      }
      items.forEach((item, index) => {
        const sharedTerminal = !!item.terminalId && terminalCounts.get(item.terminalId)! > 1
        const exact = item.sessionId && (
          bySession.get(agentId(ws.id, item.sessionId, null, null)) ??
          bySession.get(agentId(null, item.sessionId, null, null))
        )
        let obs = exact || (!sharedTerminal && item.terminalId && byTerminal.get(agentId(ws.id, null, item.terminalId, null)))
        // Matching a terminal alone is not proof that an older journal still
        // belongs to the listed row. Explicit session matches take precedence.
        if (obs && !item.sessionId && obs.sessionId && (item.stateStartedAt > obs.timestamp || closed(obs))) {
          obs = undefined
        }
        const match = obs && !matched.has(obs) &&
          (!obs.workspaceId || obs.workspaceId === ws.id) &&
          (!item.sessionId || !obs.sessionId || item.sessionId === obs.sessionId) &&
          (!item.terminalId || !obs.terminalId || item.terminalId === obs.terminalId) ? obs : undefined
        if (match) matched.add(match)
        add(ws, { index, item, observation: match, sharedTerminal })
      })
    }

    for (const [key, obs] of this.observations) {
      if (matched.has(obs)) continue
      const ws = obs.workspaceId ? byWorkspace.get(obs.workspaceId) : null
      const session = obs.sessionId ? history.get(obs.sessionId) : null
      const scanned = ws && listed.get(ws.id)
      // An event can lead a scan. Keep that evidence until a newer, conclusive
      // scan shows the terminal closed, reused, or the session moved to history.
      const replaced = scanned && obs.terminalId && scanned.some(item => item.terminalId === obs.terminalId)
      const noTerminals = ws && scanned && !ws.terminalCount && !session?.running && obs.timestamp < generatedAt
      if (replaced || closed(obs) || noTerminals || (!obs.workspaceId && !obs.sessionId)) {
        this.observations.delete(key)
        continue
      }
      if (ws) add(ws, { observation: obs })
    }

    const perWorkspace = new Map<string, number>()
    let total = 0
    for (const session of sessions) {
      const ws = session.workspaceId ? byWorkspace.get(session.workspaceId) : null
      if (!ws || agents.has(agentId(ws.id, session.sessionId, null, null))) continue
      if (!session.running) {
        const count = perWorkspace.get(ws.id) ?? 0
        if (count >= MAX_HISTORY_PER_WORKSPACE || total >= MAX_HISTORY_TOTAL) continue
        perWorkspace.set(ws.id, count + 1)
        total++
      }
      add(ws, { session })
    }
    const tracked = new Set(agents.keys())
    for (const obs of this.observations.values()) tracked.add(obs.agentId)
    for (const id of this.firstSeen.keys()) if (!tracked.has(id)) this.firstSeen.delete(id)
    return [...agents.values()]
  }
}

export function matchFocus(agents: readonly AgentRecord[], workspaceId: string, focus: LocalFocusInfo): AgentRecord | null {
  const local = agents.filter(agent => agent.workspaceId === workspaceId)
  if (focus.orcaSessionId || focus.nativeSessionId) {
    const exact = local.find(agent => agent.sessionId &&
      (agent.sessionId === focus.nativeSessionId || agent.sessionId === focus.orcaSessionId))
    if (exact) return exact
  }
  const candidates = local.filter(agent => agent.isLive && (
    (focus.activeTabId && agent.paneKey?.startsWith(focus.activeTabId + ':')) ||
    (focus.terminalId && agent.terminalId === focus.terminalId)
  ))
  if (candidates.length === 1) {
    const match = candidates[0]!
    if (!match.sessionId || (!focus.nativeSessionId && !focus.orcaSessionId)) return match
  }
  if (focus.nativeSessionId || focus.orcaSessionId || !focus.tabLabel) return null
  const sameLabel = local.filter(agent => agent.isLive && agent.title === focus.tabLabel)
  return sameLabel.length === 1 ? sameLabel[0]! : null
}
