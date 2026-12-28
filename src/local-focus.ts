import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionDetailRequest, SessionDetailResponse, SessionTimelineItem } from './protocol.ts'

export interface LocalFocusInfo {
  worktreeId: string | null
  activeTabId: string | null
  orcaSessionId: string | null
  nativeSessionId: string | null
  terminalId: string | null
  tabLabel: string | null
}

export interface SessionRecordMeta {
  orcaSessionId: string
  nativeSessionId: string | null
  modelName: string | null
  effort: string | null
  lastPrompt: string | null
}

type Sqlite = typeof import('node:sqlite')
let sqliteLoader: Promise<Sqlite | null> | undefined

// The optional native driver may be unavailable on older Orca hosts.
// Missing data is not an error; a failed query is, and callers decide how to surface it.
async function readDatabase<T>(file: string, read: (db: DatabaseSync) => T): Promise<T | null> {
  if (!existsSync(file)) return null
  sqliteLoader ??= import('node:sqlite').catch(() => null)
  const sqlite = await sqliteLoader
  if (!sqlite) return null
  const db = new sqlite.DatabaseSync(file, { readOnly: true, timeout: 150 })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

function resolveOrcaDataDir(): string | null {
  if (process.env.ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB === '1') return null
  const home = homedir()
  const os = platform()
  if (os === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca')
  }
  if (os === 'win32') {
    const appData = process.env.APPDATA
    return appData ? join(appData, 'orca') : join(home, 'AppData', 'Roaming', 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME
  return xdg ? join(xdg, 'orca') : join(home, '.config', 'orca')
}

function resolveActiveProfileDir(dataDir: string): string {
  let profileId = 'local-default'
  try {
    const indexPath = join(dataDir, 'orca-profile-index.json')
    if (existsSync(indexPath)) {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as { activeProfileId?: unknown }
      const id = parsed.activeProfileId
      if (typeof id === 'string' && id !== '.' && id !== '..' && /^[^/\\]+$/.test(id)) {
        profileId = id
      }
    }
  } catch {
    // Fall back to local-default.
  }
  return join(dataDir, 'profiles', profileId)
}

function parseJson<T>(raw: unknown): T | null {
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function focusSignature(info: LocalFocusInfo | null): string {
  if (!info) return ''
  return JSON.stringify(info)
}

export async function readLocalActiveFocus(): Promise<LocalFocusInfo | null> {
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return null
  const profileDbPath = join(resolveActiveProfileDir(dataDir), 'profile-state.db')
  const focus = await readDatabase(profileDbPath, readProfileFocus).catch(() => null)
  if (focus?.orcaSessionId) {
    const sessionId = focus.orcaSessionId
    focus.nativeSessionId = await readDatabase(join(dataDir, 'agent-session-domain.db'), db => {
      const row = db.prepare('SELECT adopted_native_id FROM agent_session_records WHERE session_id = ?').get(sessionId)
      return typeof row?.adopted_native_id === 'string' ? row.adopted_native_id || null : null
    }).catch(() => null)
  }
  return focus
}

function readProfileFocus(db: DatabaseSync): LocalFocusInfo | null {
  let orcaSessionId: string | null = null
  let terminalId: string | null = null
  let tabLabel: string | null = null
  const partStmt = db.prepare(
    "SELECT payload FROM profile_state_document_parts WHERE domain = 'workspaceSession' AND part_key = ?"
  )

  const activeWsRow = partStmt.get('["activeWorktreeId"]')
  const worktreeId = parseJson<string>(activeWsRow?.payload)
  if (typeof worktreeId !== 'string' || !worktreeId) return null

  const groupIdRow = partStmt.get(JSON.stringify(['activeGroupIdByWorktree', worktreeId]))
  const activeGroupId = parseJson<string>(groupIdRow?.payload)

  const groupsRow = partStmt.get(JSON.stringify(['tabGroups', worktreeId]))
  const groups = parseJson<Array<{ id?: string; activeTabId?: string | null }>>(groupsRow?.payload) ?? []
  const activeGroup =
    (activeGroupId ? groups.find((group) => group.id === activeGroupId) : undefined) ?? groups[0]
  let activeTabId = typeof activeGroup?.activeTabId === 'string' ? activeGroup.activeTabId : null

  if (!activeTabId) {
    const fallbackTabRow = partStmt.get(JSON.stringify(['activeTabIdByWorktree', worktreeId]))
    activeTabId = parseJson<string>(fallbackTabRow?.payload)
  }

  if (activeTabId) {
    const tabsRow = partStmt.get(JSON.stringify(['unifiedTabs', worktreeId]))
    const tabs =
      parseJson<
        Array<{
          id?: string
          entityId?: string
          contentType?: string
          label?: string | null
          customLabel?: string | null
        }>
      >(tabsRow?.payload) ?? []
    const tab = tabs.find((item) => item.id === activeTabId)
    tabLabel = (tab?.customLabel ?? tab?.label ?? null) || null

    if (tab?.contentType === 'agent-session' || activeTabId.startsWith('structured-agent-session-')) {
      orcaSessionId =
        (typeof tab?.entityId === 'string' && tab.entityId) ||
        (activeTabId.startsWith('structured-agent-session-')
          ? activeTabId.slice('structured-agent-session-'.length)
          : null)
    } else if (tab?.contentType === 'terminal') {
      terminalId = (typeof tab.entityId === 'string' && tab.entityId) || activeTabId
    }
  }
  return { worktreeId, activeTabId, orcaSessionId, nativeSessionId: null, terminalId, tabLabel }
}

export function watchLocalFocus(onChange: () => void): { dispose(): void } {
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return { dispose() {} }
  const profileDir = resolveActiveProfileDir(dataDir)
  if (!existsSync(profileDir)) return { dispose() {} }

  let watcher: FSWatcher | null = null
  try {
    watcher = watch(profileDir, (_eventType, filename) => {
      if (filename && !filename.startsWith('profile-state.db')) return
      onChange()
    })
  } catch {
    return { dispose() {} }
  }

  return {
    dispose() {
      try {
        watcher?.close()
      } catch {
        // Ignore close error.
      }
      watcher = null
    }
  }
}

function prefix(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  return text.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, '')
}

function truncateText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLen) return normalized
  return `${prefix(normalized, maxLen - 1)}…`
}

function stripInternalMarkup(text: string): string {
  return text
    .replace(/<oai-mem-citation>[\s\S]*?<\/oai-mem-citation>/g, '')
    .replace(/<model_switch>[\s\S]*?<\/model_switch>/g, '')
    .replace(/<permissions instructions>[\s\S]*?<\/permissions instructions>/g, '')
    .replace(/<skills_instructions>[\s\S]*?<\/skills_instructions>/g, '')
    .replace(/<multi_agent_role>[\s\S]*?<\/multi_agent_role>/g, '')
    .replace(/<multi_agent_mode>[\s\S]*?<\/multi_agent_mode>/g, '')
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/g, '')
    .replace(/<command_sessions>[\s\S]*?<\/command_sessions>/g, '')
    .replace(/# AGENTS\.md instructions[\s\S]*?<\/INSTRUCTIONS>/g, '')
    .trim()
}

function extractMessageText(blocks: unknown): string | null {
  if (!Array.isArray(blocks)) return null
  const pieces: string[] = []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const record = block as Record<string, unknown>
    if (record.presentation === 'image-operation') continue
    if (record.type === 'text' && typeof record.text === 'string') {
      const cleaned = stripInternalMarkup(record.text)
      if (cleaned) pieces.push(cleaned)
    }
  }
  const joined = pieces.join('\n\n').trim()
  return joined.length > 0 ? joined : null
}

function parseSessionRecordMeta(
  sessionId: string,
  nativeId: string | null,
  recordJson: string
): SessionRecordMeta {
  let modelName: string | null = null
  let effort: string | null = null
  let lastPrompt: string | null = null
  try {
    const parsed = JSON.parse(recordJson) as {
      options?: { model?: unknown; effort?: unknown }
      lastTurn?: { prompt?: unknown }
    }
    if (typeof parsed.options?.model === 'string' && parsed.options.model.trim()) {
      modelName = parsed.options.model.trim()
    }
    if (typeof parsed.options?.effort === 'string' && parsed.options.effort.trim()) {
      effort = parsed.options.effort.trim()
    }
    if (typeof parsed.lastTurn?.prompt === 'string' && parsed.lastTurn.prompt.trim()) {
      const cleanPrompt = stripInternalMarkup(parsed.lastTurn.prompt)
      if (cleanPrompt) lastPrompt = truncateText(cleanPrompt, 90)
    }
  } catch {
    // Ignore malformed record.
  }
  return { orcaSessionId: sessionId, nativeSessionId: nativeId, modelName, effort, lastPrompt }
}

// A host may expose a native id, while the journal uses Orca ids. Both
// metadata and detail must resolve aliases identically, including after resume.
export function sessionMetadata(db: DatabaseSync, ids: readonly string[]): Map<string, SessionRecordMeta> {
  const result = new Map<string, SessionRecordMeta>()
  const unique = [...new Set(ids.filter(Boolean))]
  for (let offset = 0; offset < unique.length; offset += 80) {
    const batch = unique.slice(offset, offset + 80)
    const requested = new Set(batch)
    const placeholders = batch.map(() => '?').join(',')
    const rows = db.prepare(
      `SELECT session_id, adopted_native_id, record_json FROM agent_session_records
       WHERE adopted_native_id IN (${placeholders}) OR session_id IN (${placeholders})
       ORDER BY CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.updatedAt') END DESC,
                session_id ASC`
    ).all(...batch, ...batch)
    for (const row of rows) {
      if (typeof row.session_id !== 'string' || typeof row.record_json !== 'string') continue
      const nativeId = typeof row.adopted_native_id === 'string' ? row.adopted_native_id : null
      const meta = parseSessionRecordMeta(row.session_id, nativeId, row.record_json)
      // Exact ids always win. For a native alias keep the newest record.
      if (requested.has(row.session_id)) result.set(row.session_id, meta)
      if (nativeId && requested.has(nativeId) && !result.has(nativeId)) result.set(nativeId, meta)
    }
  }
  return result
}

export async function readSessionMetaMap(ids: readonly string[]): Promise<Map<string, SessionRecordMeta>> {
  const dir = resolveOrcaDataDir()
  if (!dir || !ids.length) return new Map()
  const records = await readDatabase(join(dir, 'agent-session-domain.db'), db => sessionMetadata(db, ids))
  return records ?? new Map()
}

export function readJournal(db: DatabaseSync, request: SessionDetailRequest): SessionDetailResponse | null {
  const { agentId, sessionId, orcaSessionId } = request
  const key = orcaSessionId ?? sessionId
  if (!key) return null
  const meta = sessionMetadata(db, [key]).get(key)
  if (!meta || (orcaSessionId && orcaSessionId !== meta.orcaSessionId)) return null
  if (sessionId && sessionId !== meta.orcaSessionId && sessionId !== meta.nativeSessionId) return null

  const rows = db.prepare(
    `SELECT item_id, message_role, payload_json, ordinal
     FROM journal_items
     WHERE session_id = ? AND hidden = 0 AND kind = 'message'
       AND message_role IN ('user', 'assistant')
     ORDER BY ordinal DESC LIMIT 60`
  ).all(meta.orcaSessionId)
  const items: SessionTimelineItem[] = []
  for (const row of rows.reverse()) {
    const payload = parseJson<{ observedAt?: number; body?: { blocks?: unknown } }>(row.payload_json)
    const text = extractMessageText(payload?.body?.blocks)
    if (!text) continue
    items.push({
      id: typeof row.item_id === 'string' ? row.item_id : `j-${row.ordinal}`,
      timestamp: typeof payload?.observedAt === 'number' ? payload.observedAt : 0,
      kind: row.message_role === 'user' ? 'user' : 'assistant',
      text: prefix(text, 2400),
      truncated: text.length > 2400
    })
  }
  return {
    agentId, sessionId: meta.nativeSessionId ?? sessionId, orcaSessionId: meta.orcaSessionId,
    source: 'journal', modelName: meta.modelName, effort: meta.effort, items
  }
}

export async function readSessionDetail(request: SessionDetailRequest): Promise<SessionDetailResponse> {
  const dir = resolveOrcaDataDir()
  if (dir && (request.sessionId || request.orcaSessionId)) {
    try {
      const journal = await readDatabase(join(dir, 'agent-session-domain.db'), db => readJournal(db, request))
      if (journal) return journal
    } catch {
      // Do not leak paths or SQL via the panel bridge. Keep the last valid feed on failure.
      throw new Error('会话日志读取失败')
    }
  }
  return { ...request, source: 'status-only', modelName: null, effort: null, items: [] }
}
