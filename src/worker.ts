import type { Disposable, HostCallError, JsonValue, OrcaWorkerApi, PluginEvents } from 'orca/worker'
import {
  focusSignature,
  readLocalActiveFocus,
  readSessionDetail,
  readSessionMetaMap,
  watchLocalFocus,
  type LocalFocusInfo
} from './local-focus.ts'
import { formatAgentKind, normalizeAgentState, pathBasename } from './model.ts'
import type {
  AgentRecord,
  ProjectRecord,
  RawAgentState,
  RawWorkspaceState,
  SnapshotCounts,
  TimelineEvent,
  TopologySnapshot,
  VisualState,
  WorkspaceRecord
} from './protocol.ts'
import './protocol.ts'

const TIMELINE_STORAGE_KEY = 'timeline.v1'
const MAX_TIMELINE_EVENTS = 240
const MAX_WORKSPACES_FOR_AGENT_SCAN = 48
const AGENT_SCAN_CONCURRENCY = 6
const MAX_HISTORY_TOTAL = 40
const MAX_HISTORY_PER_WORKSPACE = 5

interface ObservedLiveAgent {
  id: string
  workspaceId: string | null
  paneKey: string
  terminalId: string | null
  sessionId: string | null
  title: string | null
  state: VisualState
  rawState: RawAgentState
  outcome: string | null
  stateStartedAt: number
  receivedAt: number
}

let activeCleanup: (() => Promise<void>) | null = null

function isHostError(error: unknown): error is HostCallError {
  return typeof error === 'object' && error !== null && 'code' in error
}

function errorCodeOf(error: unknown): string {
  if (isHostError(error) && typeof error.code === 'string') return error.code
  return 'action_failed'
}

function deriveAgentId(parts: {
  sessionId?: string | null
  terminalId?: string | null
  paneKey?: string | null
  workspaceId?: string | null
  fallbackIndex?: number
}): string {
  if (parts.sessionId) return `session:${parts.sessionId}`
  if (parts.terminalId) return `terminal:${parts.terminalId}`
  if (parts.paneKey) return `pane:${parts.paneKey}`
  return `ws:${parts.workspaceId ?? 'unknown'}:${parts.fallbackIndex ?? 0}`
}

function sanitizeStoredTimeline(raw: JsonValue | null): TimelineEvent[] {
  if (!Array.isArray(raw)) return []
  const out: TimelineEvent[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const record = item as Record<string, JsonValue>
    if (
      typeof record.id !== 'string' ||
      typeof record.timestamp !== 'number' ||
      typeof record.agentId !== 'string' ||
      typeof record.rawState !== 'string' ||
      typeof record.state !== 'string'
    ) {
      continue
    }
    out.push({
      id: record.id,
      timestamp: record.timestamp,
      agentId: record.agentId,
      agentTitle: typeof record.agentTitle === 'string' ? record.agentTitle : 'Agent',
      agentKind: typeof record.agentKind === 'string' ? record.agentKind : null,
      workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : null,
      projectId: typeof record.projectId === 'string' ? record.projectId : null,
      terminalId: typeof record.terminalId === 'string' ? record.terminalId : null,
      paneKey: typeof record.paneKey === 'string' ? record.paneKey : null,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
      state: record.state as VisualState,
      rawState: record.rawState as RawAgentState,
      previousState: typeof record.previousState === 'string' ? (record.previousState as VisualState) : null,
      durationMs: typeof record.durationMs === 'number' ? record.durationMs : null,
      outcome: typeof record.outcome === 'string' ? record.outcome : null,
      significant: typeof record.significant === 'boolean' ? record.significant : true
    })
  }
  return out.slice(-MAX_TIMELINE_EVENTS)
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      results[index] = await worker(items[index]!)
    }
  })
  await Promise.all(runners)
  return results
}

export default function activate(orca: OrcaWorkerApi) {
  const disposables: Disposable[] = []
  const observedByPane = new Map<string, ObservedLiveAgent>()
  const firstSeenByAgentId = new Map<string, number>()
  const workspaceToProject = new Map<string, string>()
  const agentTitleCache = new Map<string, { title: string; agentKind: string | null }>()
  let timeline: TimelineEvent[] = []
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let focusCheckTimer: ReturnType<typeof setTimeout> | null = null
  let snapshotInFlight: Promise<TopologySnapshot> | null = null
  let timelineDirty = false
  let eventSeq = 0
  let lastFocusSig = ''

  const storageReady = (async () => {
    if (!orca.host.has('storage.get')) return
    try {
      const saved = await orca.storage.get(TIMELINE_STORAGE_KEY)
      timeline = sanitizeStoredTimeline(saved)
      for (const item of timeline) {
        if (!firstSeenByAgentId.has(item.agentId)) {
          firstSeenByAgentId.set(item.agentId, item.timestamp)
        }
      }
    } catch (error) {
      orca.log(`failed to load stored timeline: ${errorCodeOf(error)}`)
    }
  })()

  async function flushTimeline(): Promise<void> {
    if (!timelineDirty) return
    timelineDirty = false
    if (!orca.host.has('storage.set')) return
    try {
      await orca.storage.set(TIMELINE_STORAGE_KEY, timeline as unknown as JsonValue)
    } catch (error) {
      orca.log(`failed to persist timeline: ${errorCodeOf(error)}`)
    }
  }

  function schedulePersist(): void {
    timelineDirty = true
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      void flushTimeline()
    }, 500)
  }

  function rememberFirstSeen(agentId: string, candidate: number | null): number {
    const existing = firstSeenByAgentId.get(agentId)
    if (existing !== undefined) return existing
    const value = candidate !== null && Number.isFinite(candidate) ? candidate : Date.now()
    firstSeenByAgentId.set(agentId, value)
    return value
  }

  function recordStatusChange(payload: PluginEvents['agent.status.changed']): void {
    const workspaceId = payload.workspaceListId ?? payload.workspaceId ?? null
    const agentId = deriveAgentId({
      sessionId: payload.sessionId ?? null,
      terminalId: payload.terminalId ?? null,
      paneKey: payload.paneKey,
      workspaceId
    })
    const effectiveRaw = payload.mainAgent?.state ?? payload.state
    const nextState = normalizeAgentState(effectiveRaw)
    const outcome = payload.mainAgent?.outcome ?? null
    const previous = observedByPane.get(payload.paneKey)
    const receivedAt = Number.isFinite(payload.receivedAt) ? payload.receivedAt : Date.now()
    const stateStartedAt = payload.mainAgent?.stateStartedAt ?? receivedAt

    const cachedMeta = agentTitleCache.get(agentId)
    const resolvedTitle =
      payload.title?.trim() ||
      cachedMeta?.title ||
      previous?.title ||
      formatAgentKind(cachedMeta?.agentKind ?? null) ||
      'Agent 分身'

    const durationMs =
      previous && previous.state !== nextState ? Math.max(0, receivedAt - previous.stateStartedAt) : null

    observedByPane.set(payload.paneKey, {
      id: agentId,
      workspaceId,
      paneKey: payload.paneKey,
      terminalId: payload.terminalId ?? previous?.terminalId ?? null,
      sessionId: payload.sessionId ?? previous?.sessionId ?? null,
      title: resolvedTitle,
      state: nextState,
      rawState: effectiveRaw,
      outcome,
      stateStartedAt: previous && previous.state === nextState ? previous.stateStartedAt : stateStartedAt,
      receivedAt
    })

    rememberFirstSeen(agentId, stateStartedAt)

    const lastEvent = timeline[timeline.length - 1]
    const isDuplicate =
      lastEvent &&
      lastEvent.agentId === agentId &&
      lastEvent.rawState === effectiveRaw &&
      lastEvent.outcome === outcome &&
      Math.abs(receivedAt - lastEvent.timestamp) < 2500
    if (isDuplicate) return

    const significant = !previous || previous.state !== nextState || previous.outcome !== outcome
    eventSeq += 1
    timeline.push({
      id: `evt-${receivedAt}-${eventSeq}`,
      timestamp: receivedAt,
      agentId,
      agentTitle: resolvedTitle,
      agentKind: cachedMeta?.agentKind ?? null,
      workspaceId,
      projectId: workspaceId ? (workspaceToProject.get(workspaceId) ?? null) : null,
      terminalId: payload.terminalId ?? previous?.terminalId ?? null,
      paneKey: payload.paneKey,
      sessionId: payload.sessionId ?? previous?.sessionId ?? null,
      state: nextState,
      rawState: effectiveRaw,
      previousState: previous?.state ?? null,
      durationMs,
      outcome,
      significant
    })
    if (timeline.length > MAX_TIMELINE_EVENTS) {
      timeline = timeline.slice(-MAX_TIMELINE_EVENTS)
    }
    schedulePersist()
  }

  async function buildSnapshot(): Promise<TopologySnapshot> {
    if (snapshotInFlight) return snapshotInFlight
    snapshotInFlight = collectSnapshot().finally(() => {
      snapshotInFlight = null
    })
    return snapshotInFlight
  }

  async function collectSnapshot(): Promise<TopologySnapshot> {
    await storageReady
    const generatedAt = Date.now()
    const warnings: string[] = []
    const localFocus: LocalFocusInfo | null = await readLocalActiveFocus()
    lastFocusSig = focusSignature(localFocus)

    let focusedContext: {
      workspaceId?: string
      branch: string
      displayName: string
      terminals: { id: string; title?: string }[]
    } | null = null
    if (orca.host.has('workspace.readContext')) {
      try {
        focusedContext = await orca.host.call('workspace.readContext', {})
      } catch (error) {
        warnings.push(`无法读取当前工作区上下文（${errorCodeOf(error)}）`)
      }
    }
    let focusedWorkspaceId = focusedContext?.workspaceId ?? null

    const projects: ProjectRecord[] = []
    const projectById = new Map<string, ProjectRecord>()
    if (orca.host.has('project.list')) {
      try {
        const res = await orca.host.call('project.list', {})
        for (const item of res.projects) {
          const record: ProjectRecord = {
            id: item.id,
            name: item.name,
            kind: item.kind,
            hostId: item.hostId,
            path: item.path,
            hidden: item.hidden === true
          }
          projects.push(record)
          projectById.set(record.id, record)
        }
      } catch (error) {
        warnings.push(`项目列表读取受限（${errorCodeOf(error)}）`)
      }
    }

    const workspaces: WorkspaceRecord[] = []
    const workspaceById = new Map<string, WorkspaceRecord>()
    if (orca.host.has('workspace.list')) {
      let listRes: Awaited<ReturnType<typeof orca.host.call<'workspace.list'>>> | null = null
      try {
        listRes = await orca.host.call('workspace.list', { includeStatus: true })
      } catch (error) {
        if (errorCodeOf(error) === 'invalid_params') {
          try {
            listRes = await orca.host.call('workspace.list', {})
          } catch (fallbackError) {
            warnings.push(`工作区列表读取失败（${errorCodeOf(fallbackError)}）`)
          }
        } else {
          warnings.push(`工作区列表读取失败（${errorCodeOf(error)}）`)
        }
      }

      if (listRes) {
        for (const item of listRes.workspaces) {
          const inferredProjectId =
            item.projectId ?? (item.project ? `name:${item.project}` : `orphan:${item.id}`)
          const linkedProject = projectById.get(inferredProjectId)
          const projectName = linkedProject?.name ?? item.project ?? pathBasename(item.path) ?? item.name
          const rawState: RawWorkspaceState = item.status?.state ?? 'inactive'
          const record: WorkspaceRecord = {
            id: item.id,
            projectId: inferredProjectId,
            projectName,
            kind: item.kind,
            name: item.name,
            path: item.path,
            branch: item.branch,
            hostId: item.hostId,
            focused: focusedWorkspaceId !== null && item.id === focusedWorkspaceId,
            rawState,
            unread: item.status?.unread === true,
            terminalCount: item.status?.terminalCount ?? 0,
            lastActivityAt: item.status?.lastActivityAt ?? null
          }
          workspaces.push(record)
          workspaceById.set(record.id, record)
          workspaceToProject.set(record.id, record.projectId)
        }
      }
    }

    if (localFocus?.worktreeId) {
      const normalizedLocal = localFocus.worktreeId.replace(/^(id:|worktree:)/, '')
      const matchedWs = workspaces.find((ws) => {
        const normWs = ws.id.replace(/^(id:|worktree:)/, '')
        return (
          ws.id === localFocus.worktreeId ||
          normWs === normalizedLocal ||
          (ws.path.length > 0 && normalizedLocal.endsWith(`::${ws.path}`))
        )
      })
      if (matchedWs) {
        focusedWorkspaceId = matchedWs.id
        for (const ws of workspaces) {
          ws.focused = ws.id === matchedWs.id
        }
      }
    }

    if (workspaces.length === 0 && focusedContext) {
      const fallbackWsId = focusedWorkspaceId ?? 'focused-workspace'
      const fallbackProjectId = `project:${focusedContext.displayName}`
      const record: WorkspaceRecord = {
        id: fallbackWsId,
        projectId: fallbackProjectId,
        projectName: focusedContext.displayName,
        kind: 'worktree',
        name: focusedContext.displayName,
        path: '',
        branch: focusedContext.branch || null,
        hostId: 'local',
        focused: true,
        rawState: focusedContext.terminals.length > 0 ? 'active' : 'inactive',
        unread: false,
        terminalCount: focusedContext.terminals.length,
        lastActivityAt: null
      }
      workspaces.push(record)
      workspaceById.set(record.id, record)
      workspaceToProject.set(record.id, fallbackProjectId)
    }

    type SessionEntry = Awaited<ReturnType<typeof orca.host.call<'agent.listSessions'>>>['sessions'][number]
    let sessions: SessionEntry[] = []
    const sessionById = new Map<string, SessionEntry>()
    const runningSessionWorkspaceIds = new Set<string>()
    if (orca.host.has('agent.listSessions')) {
      try {
        const res = await orca.host.call('agent.listSessions', { limit: 80 })
        sessions = res.sessions
        for (const session of sessions) {
          sessionById.set(session.sessionId, session)
          if (session.running && session.workspaceId) {
            runningSessionWorkspaceIds.add(session.workspaceId)
          }
        }
      } catch (error) {
        const code = errorCodeOf(error)
        if (code !== 'unknown_method') {
          warnings.push(`会话历史未读取（${code}）`)
        }
      }
    }

    type ListedAgent = Awaited<ReturnType<typeof orca.host.call<'agents.list'>>>['agents'][number]
    const listedByWorkspace = new Map<string, ListedAgent[]>()

    if (orca.host.has('agents.list')) {
      const scanTargets = workspaces
        .filter(
          (ws) =>
            ws.focused ||
            ws.rawState !== 'inactive' ||
            ws.terminalCount > 0 ||
            ws.unread ||
            runningSessionWorkspaceIds.has(ws.id)
        )
        .slice(0, MAX_WORKSPACES_FOR_AGENT_SCAN)

      let supportsWorkspaceParam = true
      if (scanTargets.length > 0) {
        await mapWithConcurrency(scanTargets, AGENT_SCAN_CONCURRENCY, async (ws) => {
          if (!supportsWorkspaceParam) return
          try {
            const res = await orca.host.call('agents.list', { workspaceId: ws.id })
            listedByWorkspace.set(ws.id, res.agents)
          } catch (error) {
            if (errorCodeOf(error) === 'invalid_params') {
              supportsWorkspaceParam = false
            }
          }
        })
      }

      if (!supportsWorkspaceParam && focusedWorkspaceId) {
        try {
          const res = await orca.host.call('agents.list', {})
          listedByWorkspace.set(focusedWorkspaceId, res.agents)
        } catch (error) {
          warnings.push(`当前工作区分身读取失败（${errorCodeOf(error)}）`)
        }
      }
    }

    const agents: AgentRecord[] = []
    const matchedSessionIds = new Set<string>()
    const matchedTerminalIds = new Set<string>()
    const matchedPaneKeys = new Set<string>()
    const agentIdSet = new Set<string>()

    const findObservedMatch = (
      workspaceId: string,
      sessionId: string | null,
      terminalId: string | null
    ): ObservedLiveAgent | undefined => {
      for (const obs of observedByPane.values()) {
        if (sessionId && obs.sessionId === sessionId) return obs
        if (terminalId && obs.terminalId === terminalId) return obs
        if (!sessionId && !terminalId && obs.workspaceId === workspaceId) return obs
      }
      return undefined
    }

    for (const [workspaceId, list] of listedByWorkspace.entries()) {
      const ws = workspaceById.get(workspaceId)
      if (!ws) continue
      list.forEach((item, index) => {
        const sessionId = item.sessionId ?? null
        const terminalId = item.terminalId ?? null
        const session = sessionId ? sessionById.get(sessionId) : undefined
        const observed = findObservedMatch(workspaceId, sessionId, terminalId)
        const agentId = deriveAgentId({
          sessionId,
          terminalId,
          paneKey: observed?.paneKey ?? null,
          workspaceId,
          fallbackIndex: index
        })
        if (agentIdSet.has(agentId)) return
        agentIdSet.add(agentId)
        if (sessionId) matchedSessionIds.add(sessionId)
        if (terminalId) matchedTerminalIds.add(terminalId)
        if (observed) matchedPaneKeys.add(observed.paneKey)

        const agentKind = item.agent ?? session?.agent ?? null
        const title =
          item.title?.trim() ||
          item.task?.title?.trim() ||
          session?.title?.trim() ||
          formatAgentKind(agentKind) ||
          'Agent 分身'

        const visualState = normalizeAgentState(item.state)
        const firstSeenAt = rememberFirstSeen(agentId, session?.createdAt ?? item.stateStartedAt)
        agentTitleCache.set(agentId, { title, agentKind })

        agents.push({
          id: agentId,
          workspaceId,
          projectId: ws.projectId,
          title,
          agentKind,
          modelName: null,
          effort: null,
          latestSummary: null,
          terminalId,
          paneKey: observed?.paneKey ?? null,
          sessionId,
          orcaSessionId: null,
          branch: session?.branch ?? ws.branch,
          state: visualState,
          rawState: item.state,
          outcome: observed?.outcome ?? null,
          stateStartedAt: item.stateStartedAt,
          updatedAt:
            Math.max(item.stateStartedAt, session?.updatedAt ?? 0, observed?.receivedAt ?? 0) ||
            item.stateStartedAt,
          createdAt: session?.createdAt ?? null,
          taskTitle: item.task?.title ?? null,
          messageCount: session?.messageCount ?? null,
          totalTokens: session?.totalTokens ?? null,
          isLive: true,
          isHistoryOnly: false,
          isFocusedSession: false,
          firstSeenAt
        })
      })
    }

    for (const obs of observedByPane.values()) {
      if (matchedPaneKeys.has(obs.paneKey)) continue
      if (obs.sessionId && matchedSessionIds.has(obs.sessionId)) continue
      if (obs.terminalId && matchedTerminalIds.has(obs.terminalId)) continue
      if (!obs.workspaceId) continue
      const ws = workspaceById.get(obs.workspaceId)
      if (!ws) continue
      if (agentIdSet.has(obs.id)) continue
      agentIdSet.add(obs.id)
      if (obs.sessionId) matchedSessionIds.add(obs.sessionId)
      if (obs.terminalId) matchedTerminalIds.add(obs.terminalId)

      const session = obs.sessionId ? sessionById.get(obs.sessionId) : undefined
      const agentKind = session?.agent ?? null
      const title = obs.title ?? session?.title ?? formatAgentKind(agentKind) ?? 'Agent 分身'
      const firstSeenAt = rememberFirstSeen(obs.id, session?.createdAt ?? obs.stateStartedAt)

      agents.push({
        id: obs.id,
        workspaceId: ws.id,
        projectId: ws.projectId,
        title,
        agentKind,
        modelName: null,
        effort: null,
        latestSummary: null,
        terminalId: obs.terminalId,
        paneKey: obs.paneKey,
        sessionId: obs.sessionId,
        orcaSessionId: null,
        branch: session?.branch ?? ws.branch,
        state: obs.state,
        rawState: obs.rawState,
        outcome: obs.outcome,
        stateStartedAt: obs.stateStartedAt,
        updatedAt: Math.max(obs.receivedAt, session?.updatedAt ?? 0),
        createdAt: session?.createdAt ?? null,
        taskTitle: null,
        messageCount: session?.messageCount ?? null,
        totalTokens: session?.totalTokens ?? null,
        isLive: true,
        isHistoryOnly: false,
        isFocusedSession: false,
        firstSeenAt
      })
    }

    const historyCountByWs = new Map<string, number>()
    let totalHistory = 0
    for (const session of sessions) {
      if (matchedSessionIds.has(session.sessionId)) continue
      if (!session.workspaceId) continue
      const ws = workspaceById.get(session.workspaceId)
      if (!ws) continue
      const agentId = deriveAgentId({ sessionId: session.sessionId, workspaceId: ws.id })
      if (agentIdSet.has(agentId)) continue

      if (!session.running) {
        const wsHistCount = historyCountByWs.get(ws.id) ?? 0
        if (wsHistCount >= MAX_HISTORY_PER_WORKSPACE || totalHistory >= MAX_HISTORY_TOTAL) continue
        historyCountByWs.set(ws.id, wsHistCount + 1)
        totalHistory += 1
      }

      agentIdSet.add(agentId)
      const isLive = session.running === true
      const state: VisualState = isLive
        ? ws.rawState === 'working'
          ? 'working'
          : ws.rawState === 'permission'
            ? 'attention'
            : 'done'
        : 'history'
      const firstSeenAt = rememberFirstSeen(agentId, session.createdAt ?? session.updatedAt)

      agents.push({
        id: agentId,
        workspaceId: ws.id,
        projectId: ws.projectId,
        title: session.title.trim() || formatAgentKind(session.agent) || '会话',
        agentKind: session.agent,
        modelName: null,
        effort: null,
        latestSummary: null,
        terminalId: null,
        paneKey: null,
        sessionId: session.sessionId,
        orcaSessionId: null,
        branch: session.branch ?? ws.branch,
        state,
        rawState: null,
        outcome: null,
        stateStartedAt: isLive ? session.updatedAt : null,
        updatedAt: session.updatedAt,
        createdAt: session.createdAt,
        taskTitle: null,
        messageCount: session.messageCount,
        totalTokens: session.totalTokens,
        isLive,
        isHistoryOnly: !isLive,
        isFocusedSession: false,
        firstSeenAt
      })
    }

    // Identify the exact active session in the focused workspace (when local focus metadata is available)
    let focusedAgentId: string | null = null
    if (localFocus) {
      const focusedWsAgents = focusedWorkspaceId
        ? agents.filter((agent) => agent.workspaceId === focusedWorkspaceId)
        : agents
      const matchByNative =
        localFocus.nativeSessionId
          ? agents.find((agent) => agent.sessionId === localFocus.nativeSessionId)
          : undefined
      const matchByPane =
        localFocus.activeTabId
          ? focusedWsAgents.find(
              (agent) => agent.paneKey !== null && agent.paneKey.startsWith(`${localFocus.activeTabId}:`)
            )
          : undefined
      const matchByTerminal =
        localFocus.terminalId
          ? focusedWsAgents.find((agent) => agent.terminalId === localFocus.terminalId)
          : undefined
      const matchByLabel =
        localFocus.tabLabel
          ? focusedWsAgents.find((agent) => agent.title === localFocus.tabLabel)
          : undefined
      const focusedMatch = matchByNative ?? matchByPane ?? matchByTerminal ?? matchByLabel
      if (focusedMatch) {
        focusedMatch.isFocusedSession = true
        if (localFocus.orcaSessionId) {
          focusedMatch.orcaSessionId = localFocus.orcaSessionId
        }
        focusedAgentId = focusedMatch.id
      }
    }

    // Enrich agents with real model/effort/latest prompt from local Orca session records when present
    const sessionLookupIds = agents.flatMap((agent) => {
      const ids: string[] = []
      if (agent.sessionId) ids.push(agent.sessionId)
      if (agent.orcaSessionId) ids.push(agent.orcaSessionId)
      return ids
    })
    const metaMap = await readSessionMetaMap(sessionLookupIds)
    for (const agent of agents) {
      const meta =
        (agent.orcaSessionId ? metaMap.get(agent.orcaSessionId) : undefined) ??
        (agent.sessionId ? metaMap.get(agent.sessionId) : undefined)
      if (!meta) continue
      agent.orcaSessionId = meta.orcaSessionId
      agent.modelName = meta.modelName
      agent.effort = meta.effort
      if (!agent.latestSummary && meta.lastPrompt && meta.lastPrompt !== agent.title) {
        agent.latestSummary = meta.lastPrompt
      }
    }

    for (const event of timeline) {
      if (!event.projectId && event.workspaceId) {
        event.projectId = workspaceToProject.get(event.workspaceId) ?? null
      }
    }

    const counts: SnapshotCounts = {
      working: 0,
      attention: 0,
      done: 0,
      history: 0,
      projects: projects.length,
      workspaces: workspaces.length,
      liveAgents: 0
    }
    for (const agent of agents) {
      if (agent.isHistoryOnly) {
        counts.history += 1
      } else {
        counts.liveAgents += 1
        if (agent.state === 'working') counts.working += 1
        else if (agent.state === 'attention') counts.attention += 1
        else if (agent.state === 'done') counts.done += 1
      }
    }

    return {
      generatedAt,
      focusedWorkspaceId,
      focusedAgentId,
      projects,
      workspaces,
      agents,
      timeline: [...timeline],
      counts,
      warnings
    }
  }

  function schedulePush(): void {
    if (pushTimer) return
    pushTimer = setTimeout(() => {
      pushTimer = null
      void buildSnapshot()
        .then((snapshot) => {
          orca.panels.post('topology.updated', { snapshot })
        })
        .catch((error) => {
          orca.log(`snapshot push failed: ${errorCodeOf(error)}`)
        })
    }, 180)
  }

  disposables.push(
    orca.panels.handle('topology.snapshot', async () => {
      return buildSnapshot()
    })
  )

  disposables.push(
    orca.panels.handle('session.detail', async (input) => {
      return readSessionDetail(input.agentId, input.sessionId, input.orcaSessionId)
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      recordStatusChange(payload)
      schedulePush()
    })
  )

  disposables.push(
    orca.events.on('workspace.created', () => {
      schedulePush()
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', () => {
      schedulePush()
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', () => {
      schedulePush()
    })
  )

  disposables.push(
    watchLocalFocus(() => {
      if (focusCheckTimer) return
      focusCheckTimer = setTimeout(() => {
        focusCheckTimer = null
        void readLocalActiveFocus().then((nextFocus) => {
          const nextSig = focusSignature(nextFocus)
          if (nextSig !== lastFocusSig) {
            lastFocusSig = nextSig
            schedulePush()
          }
        })
      }, 140)
    })
  )

  activeCleanup = async () => {
    if (pushTimer) {
      clearTimeout(pushTimer)
      pushTimer = null
    }
    if (focusCheckTimer) {
      clearTimeout(focusCheckTimer)
      focusCheckTimer = null
    }
    if (persistTimer) {
      clearTimeout(persistTimer)
      persistTimer = null
    }
    for (const item of disposables) {
      item.dispose()
    }
    await flushTimeline()
  }
}

export async function deactivate(): Promise<void> {
  if (activeCleanup) {
    const cleanup = activeCleanup
    activeCleanup = null
    await cleanup()
  }
}
