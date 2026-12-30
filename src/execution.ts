import type { DatabaseSync } from 'node:sqlite'
import type { TurnInfo } from './protocol.ts'

// Select only timing and safe tool metadata. Use the latest visible root
// turn, never the newest tool from an earlier turn or another producer.
const rootTurn = `
  SELECT item_id,
    json_extract(payload_json, '$.body.startedAt') AS start,
    json_extract(payload_json, '$.body.completedAt') AS end,
    json_extract(payload_json, '$.body.durationMs') AS duration,
    json_extract(payload_json, '$.body.state') AS state,
    json_extract(payload_json, '$.body.outcome') AS outcome
  FROM journal_items WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1
    AND producer_agent_id IS NULL AND producer_parent_ref IS NULL AND kind = 'turn'
    AND json_valid(payload_json)
  ORDER BY ordinal DESC LIMIT 1`
const runningTool = `
  SELECT json_extract(payload_json, '$.body.name') AS name FROM journal_items
  WHERE session_id = ? AND epoch = ? AND turn_item_id = ? AND hidden = 0 AND root = 1
    AND producer_agent_id IS NULL AND producer_parent_ref IS NULL AND kind = 'tool-call'
    AND lifecycle_state IN ('running','pending') AND json_valid(payload_json)
    AND json_extract(payload_json, '$.body.state') IN ('running','working')
  ORDER BY ordinal DESC LIMIT 1`

export class ExecutionIndex {
  private cache = new Map<string, { version: string; info: TurnInfo | null }>()

  read(db: DatabaseSync, ids: string[], force: boolean): Map<string, TurnInfo> {
    const result = new Map<string, TurnInfo>()
    const cursor = db.prepare('SELECT epoch, last_sequence FROM journal_chat_state WHERE session_id = ?')
    const turn = db.prepare(rootTurn)
    const tool = db.prepare(runningTool)
    const tracked = new Set(ids)
    for (const id of this.cache.keys()) if (!tracked.has(id)) this.cache.delete(id)
    for (const id of tracked) {
      const row = cursor.get(id)
      if (!row?.epoch) continue
      const version = JSON.stringify([row.epoch, row.last_sequence])
      const cached = this.cache.get(id)
      if (!force && cached?.version === version) {
        if (cached.info) result.set(id, cached.info)
        continue
      }
      const t = turn.get(id, row.epoch)
      let info: TurnInfo | null = null
      if (t && typeof t.start === 'number' && t.start > 0) {
        const end = typeof t.end === 'number' && t.end >= t.start ? t.end : null
        const running = t.state === 'running' && end === null
        const name = running ? tool.get(id, row.epoch, t.item_id)?.name : null
        const duration = typeof t.duration === 'number' && t.duration >= 0 ? t.duration : end && end - t.start
        if (running || end !== null) info = {
          startedAt: t.start, endedAt: end, durationMs: running ? null : duration,
          outcome: typeof t.outcome === 'string' ? t.outcome : null,
          tool: typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 64) || null : null
        }
      }
      this.cache.set(id, { version, info })
      if (info) result.set(id, info)
    }
    return result
  }
}
