import { ExecutionIndex } from './execution.ts'
import { bindChats, isThreadHome } from './chats.ts'
import type { Disposable, HostCallError, JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  focusSignature,
  SplitFocus,
  readLocalActiveFocus,
  readLocalChats,
  readSessionDetail,
  readSessionMetaMap,
  watchLocalFocus,
  watchJournal,
  withJournal
} from './local-focus.ts'
import { historyParents, SubagentIndex } from './subagents.ts'
import { AgentDirectory, historicalWorkspaces, includeActiveChat, localWorkspaceFor, matchFocus, type ListedAgent, type SessionEntry } from './agents.ts'
import { normalizeAgentState, pathBasename } from './model.ts'
import type {
  AgentRecord,
  ProjectRecord,
  RawWorkspaceState,
  SnapshotCounts,
  TimelineEvent,
  TopologySnapshot,
  WorkspaceRecord
} from './protocol.ts'
import './protocol.ts'

const FOCUS_STORAGE_KEY = 'split-focus.v1'
const TIMELINE_STORAGE_KEY = 'timeline.v1'
const MAX_TIMELINE_EVENTS = 240
const MAX_WORKSPACES_FOR_AGENT_SCAN = 48
const AGENT_SCAN_CONCURRENCY = 6
let activeCleanup: (() => Promise<void>) | null = null

function isHostError(error: unknown): error is HostCallError {
  return typeof error === 'object' && error !== null && 'code' in error
}

// Never forward arbitrary host errors, paths or request contents to plugin logs.
const publicErrorCodes = new Set([
  'invalid_request', 'invalid_params', 'unknown_method', 'capability_denied', 'consent_required',
  'not_permitted', 'rate_limited', 'unavailable', 'action_failed', 'cancelled', 'timeout', 'conflict', 'too_large'
])

function errorCodeOf(error: unknown): string {
  return isHostError(error) && publicErrorCodes.has(error.code) ? error.code : 'action_failed'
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
      (record.rawState !== 'working' && record.rawState !== 'done' &&
       record.rawState !== 'waiting' && record.rawState !== 'blocked')
    ) {
      continue
    }
    out.push({
      id: record.id,
      timestamp: record.timestamp,
      agentId: record.agentId,
      agentTitle: typeof record.agentTitle === 'string' ? record.agentTitle : 'agent',
      agentKind: typeof record.agentKind === 'string' ? record.agentKind : null,
      workspaceId: typeof record.workspaceId === 'string' ? record.workspaceId : null,
      projectId: typeof record.projectId === 'string' ? record.projectId : null,
      terminalId: typeof record.terminalId === 'string' ? record.terminalId : null,
      paneKey: typeof record.paneKey === 'string' ? record.paneKey : null,
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : null,
      state: normalizeAgentState(record.rawState),
      rawState: record.rawState,
      previousState: record.previousState === 'working' || record.previousState === 'done' ||
        record.previousState === 'attention' ? record.previousState : null,
      durationMs: typeof record.durationMs === 'number' ? record.durationMs : null,
      outcome: typeof record.outcome === 'string' ? record.outcome : null,
      significant: typeof record.significant === 'boolean' ? record.significant : true
    })
  }
  return out.slice(-MAX_TIMELINE_EVENTS)
}

async function forEachConcurrent<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let cursor = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor
      cursor += 1
      await worker(items[index]!)
    }
  })
  await Promise.all(runners)
}

function countAgents(agents: AgentRecord[], projects: number, workspaces: number): SnapshotCounts {
  const counts: SnapshotCounts = {
    working: 0,
    attention: 0,
    done: 0,
    history: 0,
    projects,
    workspaces,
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
  return counts
}

export default function activate(orca: OrcaWorkerApi) {
  return activateWithFocus(orca, readLocalActiveFocus)
}

export function activateWithFocus(
  orca: OrcaWorkerApi,
  readFocusSource: typeof readLocalActiveFocus,
  readChats = readLocalChats
) {
  const disposables: Disposable[] = []
  const directory = new AgentDirectory()
  const childIndex = new SubagentIndex()
  const executionIndex = new ExecutionIndex()
  let journalTimer: ReturnType<typeof setTimeout> | null = null
  const workspaceToProject = new Map<string, string>()
  let timeline: TimelineEvent[] = []
  let persistTimer: ReturnType<typeof setTimeout> | null = null
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let inventoryTimer: ReturnType<typeof setTimeout> | null = null
  let focusCheckTimer: ReturnType<typeof setTimeout> | null = null
  let snapshotInFlight: Promise<TopologySnapshot> | null = null
  let disposed = false
  let timelineDirty = false
  let focusDirty = false
  let focusStorageAvailable = false
  const memory = new SplitFocus(() => {
    if (disposed) return
    focusDirty = true
    schedulePersist()
  })
  const readFocus = () => readFocusSource(memory)
  let storageAvailable = false
  let pushAfterScan = false
  let saving = Promise.resolve()
  let lastFocusSig = ''
  let lastTabsSig = ''
  let latest: TopologySnapshot | null = null
  let lastScanAt = 0
  let lastJournalRebuild = 0

  function nextTimestamp(): number {
    return Math.max(Date.now(), (latest?.generatedAt ?? 0) + 1)
  }

  function broadcast(snapshot: TopologySnapshot): void {
    if (disposed) return
    // Posts have a 256 KiB limit (requests allow 1 MiB). A large timeline
    // must not silently drop updates: send an invalidation and let sync pull it.
    const payload = { snapshot }
    if (new TextEncoder().encode(JSON.stringify(payload)).length > 250_000) {
      orca.panels.post('topology.invalidated', {})
    } else {
      orca.panels.post('topology.updated', payload)
    }
  }

  async function inventoryChanged(): Promise<boolean> {
    const inventory = await readChats().catch(() => null)
    return !!inventory && JSON.stringify([inventory.tabs, [...inventory.homes]]) !== lastTabsSig
  }

  async function checkFocus(): Promise<void> {
    const focus = await readFocus()
    if (!focus || disposed || !latest) return
    const signature = focusSignature(focus)
    if (signature === lastFocusSig) return
    const ws = localWorkspaceFor(latest.workspaces, focus.worktreeId)
    const agent = ws && matchFocus(latest.agents, ws.id, focus)
    // Move the workspace and leaf together, even across projects. Only
    // reuse an existing binding; a new chat still needs a directory scan.
    if (ws && agent?.isLive && (!focus.orcaSessionId || agent.orcaSessionId === focus.orcaSessionId)) {
      lastFocusSig = signature
      if (ws.focused && latest.focusedAgentId === agent.id) return
      latest = {
        ...latest, generatedAt: nextTimestamp(), focusedWorkspaceId: ws.id, focusedAgentId: agent.id,
        workspaces: latest.workspaces.map(item => ({ ...item, focused: item.id === ws.id })),
        agents: latest.agents.map(item => ({ ...item, isFocusedSession: item.id === agent.id }))
      }
      broadcast(latest)
      return
    }
    schedulePush()
  }

  async function enrichExecution(agents: AgentRecord[], force: boolean): Promise<AgentRecord[]> {
    const ids = agents.flatMap(a => a.orcaSessionId ? [a.orcaSessionId] : [])
    if (!ids.length) return agents
    const journal = await withJournal(db => {
      const roster = childIndex.read(db, ids, force)
      // Older journal schemas may lack turn_item_id. The roster and
      // isolated conversations must remain usable without turn metrics.
      try {
        return { roster, turns: executionIndex.read(db, ids, force) }
      } catch { return { roster, turns: null } }
    })
    if (!journal) return agents
    const { roster, turns } = journal
    let changed = false
    const next = agents.map(agent => {
      const subagents = agent.orcaSessionId ? roster.get(agent.orcaSessionId) : undefined
      const turn = agent.orcaSessionId ? turns?.get(agent.orcaSessionId) : undefined
      if ((agent.subagents === subagents || JSON.stringify(agent.subagents) === JSON.stringify(subagents)) &&
          (turn === agent.turn || JSON.stringify(turn) === JSON.stringify(agent.turn))) return agent
      changed = true
      const updated = { ...agent }
      if (turn) {
        updated.turn = turn
        const at = turn.endedAt ?? turn.startedAt
        if (agent.tabState && at >= (agent.stateStartedAt ?? 0)) {
          updated.state = updated.rawState = turn.endedAt === null ? 'working' : 'done'
          updated.stateStartedAt = updated.updatedAt = at
          updated.outcome = turn.outcome
        }
      } else delete updated.turn
      if (subagents) updated.subagents = subagents
      else delete updated.subagents
      return updated
    })
    return changed ? next : agents
  }

  async function checkExecution(): Promise<void> {
    const base = latest
    if (!base || disposed || snapshotInFlight) return
    const agents = await enrichExecution(base.agents, false)
    if (disposed || base !== latest || snapshotInFlight || agents === base.agents) return
    directory.commit(agents)
    latest = { ...base, generatedAt: nextTimestamp(), agents, counts: countAgents(agents, base.counts.projects, base.counts.workspaces) }
    broadcast(latest)
  }

  const storageReady = (async () => {
    if (!orca.host.has('storage.get')) return
    try {
      const saved = await orca.storage.get(TIMELINE_STORAGE_KEY)
      // Event handlers are live while storage hydrates. Preserve arrivals.
      timeline = [...sanitizeStoredTimeline(saved), ...timeline].slice(-MAX_TIMELINE_EVENTS)
      directory.remember(timeline)
      storageAvailable = true
    } catch (error) {
      orca.log(`failed to load stored timeline: ${errorCodeOf(error)}`)
    }
    if (process.env.ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB === '1') return
    try {
      memory.restore(await orca.storage.get(FOCUS_STORAGE_KEY))
      focusStorageAvailable = true
    } catch (error) {
      orca.log(`failed to load split focus: ${errorCodeOf(error)}`)
    }
  })()

  function flushStorage(): Promise<void> {
    saving = saving.then(async () => {
      await storageReady
      if (!orca.host.has('storage.set')) return
      if (focusStorageAvailable && focusDirty) {
        focusDirty = false
        try {
          await orca.storage.set(FOCUS_STORAGE_KEY, memory.snapshot())
        } catch (error) {
          focusDirty = true
          orca.log(`failed to persist split focus: ${errorCodeOf(error)}`)
        }
      }
      if (!storageAvailable || !timelineDirty) return
      timelineDirty = false
      try {
        await orca.storage.set(TIMELINE_STORAGE_KEY, timeline.map(event => ({ ...event })))
      } catch (error) {
        timelineDirty = true
        orca.log(`failed to persist timeline: ${errorCodeOf(error)}`)
      }
    })
    return saving
  }

  function schedulePersist(): void {
    if (persistTimer) return
    persistTimer = setTimeout(() => {
      persistTimer = null
      void flushStorage()
    }, 500)
  }

  async function buildSnapshot(manual = false): Promise<TopologySnapshot> {
    if (snapshotInFlight) return snapshotInFlight
    snapshotInFlight = collectSnapshot(manual).finally(() => {
      snapshotInFlight = null
      if (pushAfterScan) {
        pushAfterScan = false
        schedulePush()
      }
    })
    return snapshotInFlight
  }

  async function collectSnapshot(manual: boolean): Promise<TopologySnapshot> {
    await storageReady
    const startedAt = Date.now()
    const warnings: string[] = []
    const initialFocus = await readFocus()
    const { tabs, homes } = await readChats().catch(() => {
      warnings.push('暂时无法读取聊天标签，仅显示宿主提供的会话')
      return { tabs: [], homes: new Set<string>() }
    })

    const tabsSig = JSON.stringify([tabs, [...homes]])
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
        if (res.truncated) warnings.push('项目过多，仅显示部分项目')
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
        if (listRes.truncated || listRes.statusTruncated) warnings.push('工作区或状态信息不完整')
        workspaceToProject.clear()
        for (const item of listRes.workspaces) {
          const threadHome = isThreadHome(item, homes)
          const inferredProjectId = threadHome ? 'threads:' + (item.hostId ?? 'local') :
            item.projectId ?? (item.project ? `name:${item.project}` : `orphan:${item.id}`)
          const linkedProject = projectById.get(inferredProjectId)
          const projectName = threadHome ? '无项目会话' : linkedProject?.name || item.project || pathBasename(item.path) || item.name
          const rawState: RawWorkspaceState = item.status?.state ?? 'inactive'
          const record: WorkspaceRecord = {
            id: item.id,
            threadHome,
            projectId: inferredProjectId,
            projectName,
            kind: item.kind,
            name: item.name,
            path: item.path,
            branch: item.branch,
            hostId: item.hostId ?? linkedProject?.hostId ?? null,
            focused: focusedWorkspaceId !== null && item.id === focusedWorkspaceId,
            rawState,
            unread: item.status?.unread === true,
            terminalCount: item.status?.terminalCount ?? 0,
            lastActivityAt: item.status?.lastActivityAt ?? null
          }
          workspaces.push(record)
          workspaceToProject.set(record.id, record.projectId)
        }
      }
    }

    const initialWs = localWorkspaceFor(workspaces, initialFocus?.worktreeId)
    // A live workspace switch can precede the profile DB commit.
    const hostWs = workspaces.find(ws => ws.id === focusedWorkspaceId)
    if (initialWs && !hostWs) {
      focusedWorkspaceId = initialWs.id
      for (const ws of workspaces) ws.focused = ws === initialWs
    }

    if (workspaces.length === 0 && focusedContext) {
      const fallbackWsId = focusedWorkspaceId ?? 'focused-workspace'
      focusedWorkspaceId = fallbackWsId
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
      workspaceToProject.set(record.id, fallbackProjectId)
    }

    // Both history and the journal are local. Native ids are not unique
    // across hosts; a remote workspace can reuse a local session identifier.
    const localWorkspaces = new Set(workspaces
      .filter(ws => ws.hostId === 'local' || ws.hostId === null)
      .map(ws => ws.id))
    let sessions: SessionEntry[] = []
    const runningSessionWorkspaceIds = new Set<string>()
    if (orca.host.has('agent.listSessions')) {
      try {
        const res = await orca.host.call('agent.listSessions', { limit: 80 })
        sessions = res.sessions.filter(session =>
          session.hostId === 'local' && (!session.workspaceId || localWorkspaces.has(session.workspaceId))
        )
        for (const session of sessions) {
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

    const listedByWorkspace = new Map<string, ListedAgent[]>()

    if (orca.host.has('agents.list')) {
      const observed = directory.observedWorkspaces()
      const targets = workspaces
        .filter(
          (ws) =>
            ws.focused ||
            ws.rawState !== 'inactive' ||
            ws.terminalCount > 0 ||
            ws.unread ||
            observed.has(ws.id) ||
            runningSessionWorkspaceIds.has(ws.id)
        )
        .sort((a, b) => Number(b.focused) - Number(a.focused))
      // Keep the existing priority and cap, then fill unused slots with
      // otherwise inactive workspaces that still contain structured chats.
      const included = new Set(targets)
      for (const id of new Set(tabs.map(tab => tab.worktreeId))) {
        const ws = localWorkspaceFor(workspaces, id)
        if (ws && !included.has(ws)) {
          targets.push(ws)
          included.add(ws)
        }
      }
      const scanTargets = targets.slice(0, MAX_WORKSPACES_FOR_AGENT_SCAN)
      if (scanTargets.length < targets.length) {
        warnings.push(`仅扫描 ${scanTargets.length}/${targets.length} 个活跃工作区，已优先读取当前工作区`)
      }
      const supportsWorkspace = orca.api.major > 1 || orca.api.minor >= 10
      if (supportsWorkspace) {
        let failed = 0
        await forEachConcurrent(scanTargets, AGENT_SCAN_CONCURRENCY, async (ws) => {
          try {
            const res = await orca.host.call('agents.list', { workspaceId: ws.id })
            listedByWorkspace.set(ws.id, res.agents)
          } catch {
            failed++
          }
        })
        if (failed) warnings.push(`${failed} 个工作区的 agent 读取失败`)
      } else if (focusedContext?.workspaceId ?? focusedWorkspaceId) {
        // Before host API 1.10 only the host's current workspace can be read.
        const id = focusedContext?.workspaceId ?? focusedWorkspaceId!
        try {
          const res = await orca.host.call('agents.list', {})
          listedByWorkspace.set(id, res.agents)
        } catch (error) {
          warnings.push(`当前工作区 agent 读取失败（${errorCodeOf(error)}）`)
        }
      }
    }

    // The user may have switched again during a slow history or host call.
    let localFocus = await readFocus() ?? initialFocus
    let candidate = localWorkspaceFor(workspaces, localFocus?.worktreeId)
    // The host announces a workspace before SQLite commits the active tab.
    // Briefly join those two signals instead of publishing an intermediate
    // workspace selection. Do not delay unrelated scans or terminal-only hosts.
    if (hostWs && initialWs && candidate === initialWs && candidate !== hostWs) {
      for (const delay of [35, 70, 115]) {
        if (disposed) break
        await new Promise(resolve => setTimeout(resolve, delay))
        localFocus = await readFocus() ?? localFocus
        candidate = localWorkspaceFor(workspaces, localFocus?.worktreeId)
        if (candidate !== initialWs) break
      }
    }
    let localWs = candidate
    if (hostWs && candidate && candidate !== hostWs && candidate === initialWs) {
      // The host read itself may predate the switch. Resolve the conflict
      // once more rather than pinning a stale workspace for the next scan.
      const current = await orca.host.call('workspace.readContext', {}).catch(() => null)
      if (current?.workspaceId !== candidate.id) localWs = null
    }
    if (localWs && localFocus) {
      if (localWs.id !== focusedWorkspaceId && !listedByWorkspace.has(localWs.id)) schedulePush()
      focusedWorkspaceId = localWs.id
      for (const ws of workspaces) ws.focused = ws === localWs
      const listed = listedByWorkspace.get(localWs.id)
      if (listed) {
        const items = listed.slice()
        if (!tabs.some(tab => tab.session === localFocus?.orcaSessionId && tab.worktreeId === localFocus.worktreeId)) {
          includeActiveChat(items, localFocus)
        }
        listedByWorkspace.set(localWs.id, items)
      }
    }
    const parents = await withJournal(historyParents).catch(() => {
      warnings.push('暂时无法读取含 subagent 的历史会话')
      return null
    })
    const archived = historicalWorkspaces(projects, workspaces, parents ?? [])
    for (const ws of archived) localWorkspaces.add(ws.id)
    let agents = directory.merge([...workspaces, ...archived], listedByWorkspace, sessions, startedAt, parents ?? [])
    const direct = localFocus && localWs ? matchFocus(agents, localWs.id, localFocus) : null
    if (direct && localFocus?.orcaSessionId) direct.orcaSessionId = localFocus.orcaSessionId

    // Keep the scoped graph id and status, but expose no local lookup key.
    // This also prevents the detail handler from accepting a forged alias.
    for (const agent of agents) {
      if (!localWorkspaces.has(agent.workspaceId)) agent.sessionId = null
    }
    const ids = agents.map(agent => agent.orcaSessionId ?? agent.sessionId).filter((id): id is string => !!id)
    try {
      const metadata = await readSessionMetaMap([...ids, ...tabs.map(tab => tab.session)])
      agents = bindChats(agents, [...workspaces, ...archived], tabs, metadata, startedAt)
    } catch {
      // A temporary metadata failure must not change the selected journal
      // identity and cause the panel to discard its cached messages.
      for (const agent of agents) {
        if (!agent.sessionId) continue
        const previous = latest?.agents.find(a => a.sessionId === agent.sessionId && a.workspaceId === agent.workspaceId)
        if (!previous || (agent.orcaSessionId && previous.orcaSessionId !== agent.orcaSessionId)) continue
        agent.id = previous.id
        agent.orcaSessionId = previous.orcaSessionId
        agent.modelName = previous.modelName
        agent.effort = previous.effort
      }
      warnings.push('暂时无法读取本地会话信息')
    }

    try {
      // Status bursts do not invalidate every chat. The epoch/sequence
      // indexes refresh changed sessions; manual and periodic reads bypass them.
      const rebuild = manual || startedAt - lastJournalRebuild >= 15_000
      agents = await enrichExecution(agents, rebuild)
      if (rebuild) lastJournalRebuild = startedAt
    } catch {
      for (const agent of agents) {
        const previous = directory.get(agent.id)
        if (agent.orcaSessionId && agent.orcaSessionId === previous?.orcaSessionId && previous.subagents) {
          agent.subagents = previous.subagents
        }
      }
      warnings.push('subagent 时间线暂时不可用')
    }
    // Metadata enrichment can establish an exact binding that the first
    // pass could not see. Recheck after all asynchronous work, so a late
    // full scan never replaces a faster tab switch with stale highlights.
    const finalFocus = await readFocus() ?? localFocus
    const finalWs = localWorkspaceFor(workspaces, finalFocus?.worktreeId)
    const moved = finalWs && finalWs !== candidate
    const target = moved ? finalWs : localWs
    if (moved) {
      focusedWorkspaceId = finalWs.id
      for (const ws of workspaces) ws.focused = ws === finalWs
      if (!listedByWorkspace.has(finalWs.id)) schedulePush()
    }
    const focused = target && finalFocus ? matchFocus(agents, target.id, finalFocus) : null
    if (focused) focused.isFocusedSession = true
    if (finalFocus?.orcaSessionId && !focused && focusSignature(finalFocus) !== focusSignature(localFocus)) {
      schedulePush()
    }
    directory.commit(agents)
    const counts = countAgents(agents, projects.length, workspaces.length)

    lastTabsSig = tabsSig
    lastFocusSig = focusSignature(finalFocus)
    lastScanAt = Date.now()
    latest = {
      generatedAt: nextTimestamp(),
      focusedWorkspaceId,
      focusedAgentId: focused?.id ?? null,
      projects,
      workspaces: [...workspaces, ...archived],
      agents,
      timeline: timeline.map(event => ({
        ...event,
        projectId: event.projectId ?? (event.workspaceId ? workspaceToProject.get(event.workspaceId) ?? null : null)
      })),
      counts,
      warnings
    }
    return latest
  }

  function schedulePush(): void {
    if (disposed || pushTimer) return
    if (snapshotInFlight) {
      pushAfterScan = true
      return
    }
    pushTimer = setTimeout(() => {
      pushTimer = null
      void publish()
    }, 180)
  }

  async function publish(): Promise<void> {
    try {
      // Do not silently reuse a scan that began before the event. Events
      // arriving while it runs are coalesced into one trailing scan.
      if (snapshotInFlight) {
        pushAfterScan = true
        return
      }
      const snapshot = await buildSnapshot()
      broadcast(snapshot)
    } catch (error) {
      orca.log(`snapshot push failed: ${errorCodeOf(error)}`)
    }
  }

  disposables.push(
    orca.panels.handle('topology.snapshot', async () => {
      // A manual request must sample after the click. Concurrent waiters
      // join a single trailing scan, even if the preceding one failed.
      if (snapshotInFlight) await snapshotInFlight.catch(() => {})
      return buildSnapshot(true)
    }),
    orca.panels.handle('topology.sync', async ({ since }) => {
      if (!latest || Date.now() - lastScanAt >= 15_000) return buildSnapshot()
      await checkFocus()
      // A background close may not change the focused tab. If the file
      // watcher missed it, reconcile on the visible panel's next probe.
      if (!snapshotInFlight && await inventoryChanged()) {
        // Consume any pending push here so the caller and other panels
        // get the same fresh inventory rather than two successive scans.
        if (pushTimer) {
          clearTimeout(pushTimer)
          pushTimer = null
        }
        const refreshed = await buildSnapshot()
        broadcast(refreshed)
        return refreshed
      }
      await checkExecution().catch(() => {}) // Full scans surface persistent journal errors.
      return latest.generatedAt > since ? latest : null
    })
  )

  disposables.push(
    orca.panels.handle('session.detail', async (input) => {
      const agent = directory.get(input.agentId)
      if (!agent || agent.sessionId !== input.sessionId || agent.orcaSessionId !== input.orcaSessionId) {
        throw new Error('会话已变更，请刷新拓扑')
      }
      const request = { agentId: agent.id, sessionId: agent.sessionId, orcaSessionId: agent.orcaSessionId }
      if (input.child === undefined) return readSessionDetail(request)
      const child = agent.subagents?.find(item => item.id === input.child?.id && item.epoch === input.child?.epoch)
      if (!child || !agent.orcaSessionId || (input.before !== undefined && !Number.isSafeInteger(input.before))) {
        throw new Error('子会话已变更，请刷新拓扑')
      }
      return readSessionDetail({
        ...request, child: { id: child.id, epoch: child.epoch }, before: input.before
      })
    })
  )

  disposables.push(
    orca.events.on('agent.status.changed', (payload) => {
      const event = directory.observe(payload, workspaceToProject)
      if (event) {
        timeline.push(event)
        if (timeline.length > MAX_TIMELINE_EVENTS) timeline.shift()
        timelineDirty = true
        schedulePersist()
        schedulePush()
      }
    })
  )

  disposables.push(
    orca.events.on('workspace.created', () => {
      schedulePush()
    })
  )

  disposables.push(
    orca.events.on('workspace.removed', (payload) => {
      const id = payload.workspaceListId ?? payload.workspaceId
      directory.removeWorkspace(id)
      workspaceToProject.delete(id)
      schedulePush()
    })
  )

  disposables.push(
    orca.events.on('workspace.changed', () => {
      schedulePush()
    })
  )

  disposables.push(
    watchJournal(() => {
      if (disposed || journalTimer || !latest) return
      journalTimer = setTimeout(() => {
        journalTimer = null
        void checkExecution().catch(() => {}) // Reconcile again on the next visible sync.
      }, 350)
    }),
    watchLocalFocus(() => {
      if (disposed || (!latest && !snapshotInFlight)) return
      // Prioritize the active split. Enumerating every background tab is
      // unnecessary on each editor selection or cursor write.
      if (!focusCheckTimer) focusCheckTimer = setTimeout(() => {
        focusCheckTimer = null
        void checkFocus().catch(error => orca.log(`focus update failed: ${errorCodeOf(error)}`))
      }, 50)
      if (!inventoryTimer) inventoryTimer = setTimeout(() => {
        inventoryTimer = null
        void inventoryChanged().then(changed => {
          if (changed) schedulePush()
        })
      }, 300)
    })
  )

  activeCleanup = async () => {
    disposed = true
    if (journalTimer) clearTimeout(journalTimer)
    if (inventoryTimer) clearTimeout(inventoryTimer)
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
    await flushStorage()
  }
}

export async function deactivate(): Promise<void> {
  if (activeCleanup) {
    const cleanup = activeCleanup
    activeCleanup = null
    await cleanup()
  }
}
