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
  paused: (change: TopologySnapshot | Error) => boolean,
  setBusy: (busy: boolean) => void
) {
  let loading = false
  let queued = false
  let syncing = false
  let latest = 0
  let revision = 0
  let pending: TopologySnapshot | Error | null = null

  function flush(force = false): boolean {
    if (!pending || (!force && paused(pending))) return false
    const change = pending
    pending = null
    apply(change)
    return true
  }

  function push(snapshot: TopologySnapshot, force = false): void {
    if (snapshot.generatedAt < latest) return
    latest = snapshot.generatedAt
    revision++
    pending = snapshot
    flush(force)
  }

  async function refresh(force = false): Promise<void> {
    if (loading) {
      queued ||= force
      return
    }
    loading = true
    setBusy(true)
    try {
      do {
        queued = false
        const started = revision
        let next: TopologySnapshot | Error
        try {
          next = await read()
        } catch (error) {
          next = error instanceof Error ? error : new Error(String(error))
        }
        if (queued) {
          force = true
          continue
        }
        if (next instanceof Error) {
          if (started === revision && !pending) pending = next
          flush(force)
        } else if (started === revision || next.generatedAt > latest) {
          push(next, force)
        } else if (force) {
          flush(true)
        }
      } while (queued)
    } finally {
      loading = false
      setBusy(false)
    }
  }

  // A slow background sync must never consume the next explicit refresh.
  async function reconcile(sync: (since: number) => Promise<TopologySnapshot | null>): Promise<void> {
    if (syncing || loading) return
    syncing = true
    const started = revision
    try {
      const next = await sync(latest)
      if (next && next.generatedAt > latest) push(next)
    } catch (error) {
      if (started === revision && !loading && !pending) {
        pending = error instanceof Error ? error : new Error(String(error))
        flush()
      }
    } finally {
      syncing = false
    }
  }

  return { push, refresh, reconcile, flush }
}

interface Session {
  request: SessionDetailRequest
  detail: SessionDetailResponse | null
  failed: boolean
  loading: boolean
  queued: boolean
  older: boolean
  pages: number
}

function sameContent(a: SessionDetailResponse | null, b: SessionDetailResponse): boolean {
  return a !== null && a.before === b.before && a.modelName === b.modelName && a.effort === b.effort &&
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

  function select(agent: Pick<AgentRecord, 'id' | 'sessionId' | 'orcaSessionId'> | null, child?: SessionDetailRequest['child']): boolean {
    if (!agent || (!agent.sessionId && !agent.orcaSessionId)) {
      const changed = current !== null
      current = null
      return changed
    }
    const { id: agentId, sessionId, orcaSessionId } = agent
    const prev = current?.request
    if (prev && prev.agentId === agentId && (orcaSessionId || prev.sessionId === sessionId) && prev.orcaSessionId === orcaSessionId &&
        prev.child?.id === child?.id && prev.child?.epoch === child?.epoch) {
      prev.sessionId = sessionId
      return false
    }
    current = {
      request: { agentId, sessionId, orcaSessionId, ...(child ? { child: { id: child.id, epoch: child.epoch } } : {}) },
      older: false, pages: 1,
      detail: null, failed: false, loading: false, queued: false
    }
    return true
  }

  async function refresh(force = false, older = false): Promise<void> {
    const session = current
    if (!session || !visible()) return
    if (older && session.detail?.before === undefined) return
    session.older ||= older
    if (session.loading) {
      session.queued ||= force || older
      return
    }
    session.loading = true
    try {
      do {
        session.queued = false
        const previous = session.detail
        const before = session.older ? previous?.before : undefined
        session.older = false
        let next: SessionDetailResponse
        let pages = session.pages
        try {
          next = await read(before === undefined ? session.request : { ...session.request, before })
          if (session !== current) return
          if (before === undefined && previous && session.pages > 1 && session.request.child) {
            // Re-validate previously loaded pages from the source so items
            // hidden or removed within the same epoch disappear on refresh.
            const targetPages = session.pages
            let combined = next.items
            let cursor = next.before
            let fetched = 1
            while (fetched < targetPages && cursor !== undefined) {
              const olderPage = await read({ ...session.request, before: cursor })
              if (session !== current) return
              combined = [...olderPage.items, ...combined]
              fetched++
              if (olderPage.before === undefined || olderPage.before >= cursor) {
                cursor = undefined
                break
              }
              cursor = olderPage.before
            }
            next = { ...next, items: combined }
            if (cursor !== undefined) next.before = cursor
            else delete next.before
            pages = fetched
          }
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
        if (previous && before !== undefined) {
          next = { ...next, items: [...next.items, ...previous.items] }
          session.pages++
        } else {
          session.pages = pages
        }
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
