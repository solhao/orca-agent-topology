import type { DatabaseSync } from 'node:sqlite'
import type { SessionDetailRequest, SessionDetailResponse, SessionTimelineItem, SubagentRecord } from './protocol.ts'

type Block = { type?: string; id?: string; agents?: Block[]; lastMessage?: unknown } & Partial<SubagentRecord>
type Payload = { observedAt?: number; body?: { blocks?: Block[] } }

function parse(raw: unknown): Payload | null {
  if (typeof raw !== 'string') return null
  try { return JSON.parse(raw) as Payload } catch { return null }
}

function blocks(raw: unknown): Block[] {
  const list = parse(raw)?.body?.blocks
  if (!Array.isArray(list)) return []
  return list.flatMap(b => b?.type === 'subagent' ? [b] :
    b?.type === 'subagent-group' && Array.isArray(b.agents) ? b.agents : [])
}

function label(value: unknown, limit = 160): string | null {
  return typeof value === 'string' ? value.trim().slice(0, limit) || null : null
}

const states = new Set(['working', 'waiting', 'blocked', 'completed', 'idle', 'failed', 'stopped', 'unverifiable'])
const rosterSQL = `
  SELECT n.subagent_id, j.payload_json
  FROM journal_item_subagent_names n
  JOIN journal_items j USING (session_id, epoch, item_id)
  WHERE n.session_id = ? AND n.epoch = ? AND n.hidden = 0 AND j.hidden = 0`

interface Entry {
  epoch: string
  sequence: number
  children: SubagentRecord[]
}

// This index belongs to one worker. Never cache conversation bodies or tool payloads.
export class SubagentIndex {
  private entries = new Map<string, Entry>()

  read(db: DatabaseSync, ids: readonly string[], force = false): Map<string, SubagentRecord[]> {
    const next = new Map<string, Entry>()
    const result = new Map<string, SubagentRecord[]>()
    const state = db.prepare('SELECT epoch, last_sequence FROM journal_chat_state WHERE session_id = ?')
    const roster = db.prepare(rosterSQL + ' ORDER BY j.sequence, j.sequence_index, j.ordinal')
    for (const id of new Set(ids)) {
      const row = state.get(id)
      if (typeof row?.epoch !== 'string' || !row.epoch) continue
      const epoch = row.epoch
      const sequence = Number(row.last_sequence)
      let entry = this.entries.get(id)
      if (force || entry?.epoch !== epoch || entry.sequence !== sequence) {
        const agents = new Map<string, SubagentRecord>()
        for (const r of roster.all(id, epoch)) {
          for (const b of blocks(r.payload_json)) {
            if (!b?.id || b.id !== r.subagent_id) continue
            agents.set(b.id, {
              id: b.id, epoch, label: label(b.label) ?? 'subagent',
              state: b.state && states.has(b.state) ? b.state : 'unverifiable',
              startedAt: typeof b.startedAt === 'number' ? b.startedAt : 0,
              settledAt: typeof b.settledAt === 'number' ? b.settledAt : null,
              model: label(b.model), effort: label(b.effort), tokens: typeof b.tokens === 'number' ? b.tokens : null
            })
          }
        }
        const children = [...agents.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
        entry = { epoch, sequence, children }
      }
      next.set(id, entry)
      if (entry.children.length) result.set(id, entry.children)
    }
    this.entries = next
    return result
  }
}

function toolSummary(row: Record<string, unknown>): string {
  const state = row.tool_state === 'failed' ? '失败' : row.tool_state === 'completed' ? '完成'
    : row.tool_state === 'working' || row.tool_state === 'running' ? '执行中' : '调用'
  const duration = typeof row.duration === 'number' ? ' · ' + (row.duration / 1000).toFixed(1) + 's' : ''
  return (label(row.tool_name, 64) ?? '工具') + ' · ' + state + duration
}

export function readChildJournal(
  db: DatabaseSync, request: SessionDetailRequest, session: string,
  extract: (blocks: unknown) => string | null, clean: (text: string) => string
): SessionDetailResponse | null {
  const child = request.child
  if (!child?.id || !child.epoch || session !== request.orcaSessionId) return null
  // Recheck the live epoch and visible parent link inside the same read transaction.
  const current = db.prepare('SELECT epoch FROM journal_chat_state WHERE session_id = ?').get(session)
  if (current?.epoch !== child.epoch) return null
  const link = db.prepare(rosterSQL + ' AND n.subagent_id = ? ORDER BY j.sequence DESC, j.sequence_index DESC, j.ordinal DESC LIMIT 1')
    .get(session, child.epoch, child.id)
  const block = blocks(link?.payload_json).find(b => b?.id === child.id)
  if (!block) return null
  // Project only safe tool metadata. Do not expose command input, output or reasoning.
  const rows = db.prepare(`
    SELECT item_id, ordinal, kind, message_role,
      CASE WHEN kind = 'message' THEN payload_json END AS message,
      json_extract(payload_json, '$.observedAt') AS at_ms,
      json_extract(payload_json, '$.body.name') AS tool_name,
      json_extract(payload_json, '$.body.state') AS tool_state,
      json_extract(payload_json, '$.body.durationMs') AS duration
    FROM journal_items
    WHERE session_id = ? AND epoch = ? AND producer_agent_id = ? AND hidden = 0 AND root = 0
      AND ordinal < ? AND (kind = 'tool-call' OR (kind = 'message' AND message_role IN ('assistant','user')))
      AND json_valid(payload_json)
    ORDER BY ordinal DESC LIMIT 61
  `).all(session, child.epoch, child.id, request.before ?? Number.MAX_SAFE_INTEGER)
  const page = rows.slice(0, 60).reverse()
  const items: SessionTimelineItem[] = []
  for (const row of page) {
    const tool = row.kind === 'tool-call'
    const text = tool ? toolSummary(row) : extract(parse(row.message)?.body?.blocks)
    if (!text) continue
    items.push({
      id: String(row.item_id), ordinal: Number(row.ordinal), timestamp: Number(row.at_ms) || 0,
      kind: tool ? 'tool' : row.message_role === 'user' ? 'user' : 'assistant',
      text: text.slice(0, 2400).replace(/[\uD800-\uDBFF]$/, ''), truncated: text.length > 2400
    })
  }
  if (request.before === undefined && typeof block.lastMessage === 'string') {
    const summary = clean(block.lastMessage)
    const match = items.find(item => item.kind === 'assistant' && item.text === summary)
    if (match && block.state === 'failed') match.kind = 'failure'
    if (summary && !match) {
      items.push({ id: 'summary:' + child.id, timestamp: block.settledAt ?? 0,
        kind: block.state === 'failed' ? 'failure' : 'summary',
        text: summary.slice(0, 2400).replace(/[\uD800-\uDBFF]$/, ''), truncated: summary.length > 2400 })
    }
  }
  return {
    agentId: request.agentId, sessionId: request.sessionId, orcaSessionId: session,
    source: 'journal', modelName: label(block.model), effort: label(block.effort), items,
    ...(rows.length > 60 ? { before: Number(page[0]!.ordinal) } : {})
  }
}

export interface HistoryParent {
  worktreeId: string
  orcaSessionId: string
  nativeSessionId: string | null
  title: string
  provider: string
  createdAt: number | null
  updatedAt: number
}

// The host's recent-session window often excludes every historical parent
// with children. Supplement it only with verified local, current-epoch links.
export function historyParents(db: DatabaseSync): HistoryParent[] {
  const rows = db.prepare(`
    SELECT c.workspace_id, c.session_id, c.last_activity_at, r.adopted_native_id,
      json_extract(r.record_json, '$.provider') AS provider,
      json_extract(r.record_json, '$.conversationName') AS title,
      json_extract(r.record_json, '$.createdAt') AS created
    FROM journal_chat_state c JOIN agent_session_records r USING(session_id)
    WHERE json_valid(r.record_json)
      AND json_extract(r.record_json, '$.location.executionHostId') = 'local'
      AND json_extract(r.record_json, '$.location.workspaceId') = c.workspace_id
      AND EXISTS (
        SELECT 1 FROM journal_item_subagent_names n JOIN journal_items j USING(session_id, epoch, item_id)
        WHERE n.session_id = c.session_id AND n.epoch = c.epoch AND n.hidden = 0 AND j.hidden = 0
      )
    ORDER BY c.last_activity_at DESC LIMIT 40
  `).all()
  return rows.flatMap(row => typeof row.workspace_id === 'string' && typeof row.session_id === 'string' ? [{
    worktreeId: row.workspace_id, orcaSessionId: row.session_id,
    nativeSessionId: typeof row.adopted_native_id === 'string' ? row.adopted_native_id || null : null,
    title: label(row.title) ?? '历史会话', provider: label(row.provider) ?? 'agent',
    createdAt: typeof row.created === 'number' ? row.created : null, updatedAt: Number(row.last_activity_at)
  }] : [])
}
