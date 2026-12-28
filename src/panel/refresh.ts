import type {
  AgentRecord,
  SessionDetailRequest,
  SessionDetailResponse,
  TopologySnapshot
} from '../protocol.ts'

// Pushes and explicit reads must pass through the same ordering and selection
// barrier. Two consecutive pushes can legitimately share a millisecond.
export function createSnapshotFeed(
  read: () => Promise<TopologySnapshot>,
  apply: (change: TopologySnapshot | Error) => void,
  paused: () => boolean,
  setBusy: (busy: boolean) => void
) {
  let loading = false
  let latest = -Infinity
  let revision = 0
  let pending: TopologySnapshot | Error | null = null

  function flush(): boolean {
    if (!pending || paused()) return false
    const change = pending
    pending = null
    apply(change)
    return true
  }

  function push(snapshot: TopologySnapshot): void {
    if (snapshot.generatedAt < latest) return
    latest = snapshot.generatedAt
    revision++
    pending = snapshot
    flush()
  }

  async function refresh(): Promise<void> {
    if (loading) return
    loading = true
    setBusy(true)
    const started = revision
    let next: TopologySnapshot
    try {
      next = await read()
    } catch (error) {
      if (started === revision && !pending) {
        pending = error instanceof Error ? error : new Error(String(error))
        flush()
      }
      return
    } finally {
      loading = false
      setBusy(false)
    }
    if (started === revision || next.generatedAt > latest) push(next)
  }

  return { push, refresh, flush }
}

interface Session {
  request: SessionDetailRequest
  detail: SessionDetailResponse | null
  failed: boolean
  loading: boolean
  queued: boolean
}

function sameContent(a: SessionDetailResponse | null, b: SessionDetailResponse): boolean {
  return a !== null && a.modelName === b.modelName && a.effort === b.effort &&
    a.items.length === b.items.length && a.items.every((item, i) => {
      const other = b.items[i]!
      return item.id === other.id && item.timestamp === other.timestamp &&
        item.kind === other.kind && item.text === other.text && item.truncated === other.truncated
    })
}

export function createDetailFeed(
  read: (input: SessionDetailRequest) => Promise<SessionDetailResponse>,
  onChange: () => void,
  visible: () => boolean
) {
  let current: Session | null = null

  function select(agent: Pick<AgentRecord, 'id' | 'sessionId' | 'orcaSessionId'> | null): boolean {
    if (!agent || (!agent.sessionId && !agent.orcaSessionId)) {
      const changed = current !== null
      current = null
      return changed
    }
    const { id: agentId, sessionId, orcaSessionId } = agent
    const prev = current?.request
    if (prev && prev.agentId === agentId && prev.sessionId === sessionId && prev.orcaSessionId === orcaSessionId) {
      return false
    }
    current = {
      request: { agentId, sessionId, orcaSessionId },
      detail: null, failed: false, loading: false, queued: false
    }
    return true
  }

  async function refresh(force = false): Promise<void> {
    const session = current
    if (!session || !visible()) return
    if (session.loading) {
      session.queued ||= force
      return
    }
    session.loading = true
    try {
      do {
        session.queued = false
        let next: SessionDetailResponse
        try {
          next = await read(session.request)
        } catch {
          if (session !== current) return
          if (!session.failed) {
            session.failed = true
            onChange()
          }
          continue
        }
        // Object identity also rejects the first A after A → B → A. Pushes
        // for the same selection never invalidate a successful in-flight read.
        if (session !== current) return
        if (!session.failed && sameContent(session.detail, next)) continue
        session.detail = next
        session.failed = false
        onChange()
      } while (session === current && session.queued && visible())
    } finally {
      session.loading = false
    }
  }

  return { select, refresh, get current() { return current } }
}
