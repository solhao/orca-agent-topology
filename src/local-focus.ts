import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { homedir, platform } from 'node:os'
import { join } from 'node:path'
import type { SessionDetailResponse, SessionTimelineItem } from './protocol.ts'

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

interface SqliteModule {
  DatabaseSync: new (
    location: string,
    options?: { readOnly?: boolean; timeout?: number }
  ) => {
    prepare(sql: string): {
      get(...params: unknown[]): Record<string, unknown> | undefined
      all(...params: unknown[]): Record<string, unknown>[]
    }
    close(): void
  }
}

let sqliteLoader: Promise<SqliteModule | null> | null = null

function loadSqlite(): Promise<SqliteModule | null> {
  if (!sqliteLoader) {
    sqliteLoader = import('node:sqlite')
      .then((mod) => mod as unknown as SqliteModule)
      .catch(() => null)
  }
  return sqliteLoader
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
      if (typeof parsed.activeProfileId === 'string' && parsed.activeProfileId.length > 0) {
        profileId = parsed.activeProfileId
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
  return [
    info.worktreeId ?? '',
    info.activeTabId ?? '',
    info.orcaSessionId ?? '',
    info.nativeSessionId ?? '',
    info.terminalId ?? ''
  ].join('|')
}

export async function readLocalActiveFocus(): Promise<LocalFocusInfo | null> {
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return null
  const profileDir = resolveActiveProfileDir(dataDir)
  const profileDbPath = join(profileDir, 'profile-state.db')
  if (!existsSync(profileDbPath)) return null

  const sqlite = await loadSqlite()
  if (!sqlite) return null

  let worktreeId: string | null = null
  let activeTabId: string | null = null
  let orcaSessionId: string | null = null
  let terminalId: string | null = null
  let tabLabel: string | null = null

  let profileDb: InstanceType<SqliteModule['DatabaseSync']> | null = null
  try {
    profileDb = new sqlite.DatabaseSync(profileDbPath, { readOnly: true, timeout: 150 })
    const partStmt = profileDb.prepare(
      "SELECT payload FROM profile_state_document_parts WHERE domain = 'workspaceSession' AND part_key = ?"
    )

    const activeWsRow = partStmt.get('["activeWorktreeId"]')
    worktreeId = parseJson<string>(activeWsRow?.payload)
    if (!worktreeId) return null

    const groupIdRow = partStmt.get(JSON.stringify(['activeGroupIdByWorktree', worktreeId]))
    const activeGroupId = parseJson<string>(groupIdRow?.payload)

    const groupsRow = partStmt.get(JSON.stringify(['tabGroups', worktreeId]))
    const groups = parseJson<Array<{ id?: string; activeTabId?: string | null }>>(groupsRow?.payload) ?? []
    const activeGroup =
      (activeGroupId ? groups.find((group) => group.id === activeGroupId) : undefined) ?? groups[0]
    activeTabId = typeof activeGroup?.activeTabId === 'string' ? activeGroup.activeTabId : null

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
  } catch {
    return null
  } finally {
    try {
      profileDb?.close()
    } catch {
      // Ignore close error.
    }
  }

  let nativeSessionId: string | null = null
  if (orcaSessionId) {
    const sessionDbPath = join(dataDir, 'agent-session-domain.db')
    if (existsSync(sessionDbPath)) {
      let sessionDb: InstanceType<SqliteModule['DatabaseSync']> | null = null
      try {
        sessionDb = new sqlite.DatabaseSync(sessionDbPath, { readOnly: true, timeout: 150 })
        const row = sessionDb
          .prepare('SELECT adopted_native_id FROM agent_session_records WHERE session_id = ?')
          .get(orcaSessionId)
        if (typeof row?.adopted_native_id === 'string' && row.adopted_native_id.length > 0) {
          nativeSessionId = row.adopted_native_id
        }
      } catch {
        // Non-fatal: tabLabel / orcaSessionId can still match.
      } finally {
        try {
          sessionDb?.close()
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  return {
    worktreeId,
    activeTabId,
    orcaSessionId,
    nativeSessionId,
    terminalId,
    tabLabel
  }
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
function truncateText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLen) return normalized
  return `${normalized.slice(0, maxLen - 1)}…`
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

export async function readSessionMetaMap(
  lookupIds: readonly string[]
): Promise<Map<string, SessionRecordMeta>> {
  const result = new Map<string, SessionRecordMeta>()
  if (lookupIds.length === 0) return result
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return result
  const sessionDbPath = join(dataDir, 'agent-session-domain.db')
  if (!existsSync(sessionDbPath)) return result

  const sqlite = await loadSqlite()
  if (!sqlite) return result

  const unique = [...new Set(lookupIds.filter((id) => id.length > 0))].slice(0, 80)
  if (unique.length === 0) return result

  let db: InstanceType<SqliteModule['DatabaseSync']> | null = null
  try {
    db = new sqlite.DatabaseSync(sessionDbPath, { readOnly: true, timeout: 150 })
    const placeholders = unique.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT session_id, adopted_native_id, record_json FROM agent_session_records WHERE adopted_native_id IN (${placeholders}) OR session_id IN (${placeholders})`
      )
      .all(...unique, ...unique)

    for (const row of rows) {
      if (typeof row.session_id !== 'string' || typeof row.record_json !== 'string') continue
      const nativeId = typeof row.adopted_native_id === 'string' ? row.adopted_native_id : null
      const meta = parseSessionRecordMeta(row.session_id, nativeId, row.record_json)
      result.set(row.session_id, meta)
      if (nativeId) result.set(nativeId, meta)
    }
  } catch {
    return result
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
  return result
}

export async function readSessionDetail(
  agentId: string,
  sessionId: string | null,
  orcaSessionId: string | null,
  limit = 60
): Promise<SessionDetailResponse> {
  const empty: SessionDetailResponse = {
    agentId,
    sessionId,
    orcaSessionId,
    source: 'status-only',
    modelName: null,
    effort: null,
    lastPrompt: null,
    items: []
  }
  if (!sessionId && !orcaSessionId) return empty

  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return empty
  const sessionDbPath = join(dataDir, 'agent-session-domain.db')
  if (!existsSync(sessionDbPath)) return empty

  const sqlite = await loadSqlite()
  if (!sqlite) return empty

  let db: InstanceType<SqliteModule['DatabaseSync']> | null = null
  try {
    db = new sqlite.DatabaseSync(sessionDbPath, { readOnly: true, timeout: 150 })
    const recordRow = orcaSessionId
      ? db
          .prepare('SELECT session_id, adopted_native_id, record_json FROM agent_session_records WHERE session_id = ?')
          .get(orcaSessionId)
      : db
          .prepare(
            'SELECT session_id, adopted_native_id, record_json FROM agent_session_records WHERE adopted_native_id = ? OR session_id = ? ORDER BY json_extract(record_json, "$.updatedAt") DESC LIMIT 1'
          )
          .get(sessionId, sessionId)

    if (!recordRow || typeof recordRow.session_id !== 'string' || typeof recordRow.record_json !== 'string') {
      return empty
    }

    const resolvedOrcaId = recordRow.session_id
    const resolvedNativeId =
      typeof recordRow.adopted_native_id === 'string' ? recordRow.adopted_native_id : sessionId
    const meta = parseSessionRecordMeta(resolvedOrcaId, resolvedNativeId, recordRow.record_json)

    const rows = db
      .prepare(
        `SELECT item_id, message_role, payload_json
         FROM journal_items
         WHERE session_id = ?
           AND hidden = 0
           AND kind = 'message'
           AND message_role IN ('user', 'assistant')
         ORDER BY ordinal DESC
         LIMIT ?`
      )
      .all(resolvedOrcaId, limit)

    const items: SessionTimelineItem[] = []
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!
      if (typeof row.payload_json !== 'string') continue
      const role = row.message_role === 'user' ? 'user' : 'assistant'
      let payload: {
        itemId?: string
        observedAt?: number
        body?: Record<string, unknown>
      }
      try {
        payload = JSON.parse(row.payload_json) as typeof payload
      } catch {
        continue
      }
      const body = payload.body
      if (!body || typeof body !== 'object') continue
      const text = extractMessageText(body.blocks)
      if (!text) continue
      const timestamp = typeof payload.observedAt === 'number' ? payload.observedAt : Date.now()
      const id = typeof row.item_id === 'string' ? row.item_id : `j-${i}`
      const clipped = text.length > 2400 ? `${text.slice(0, 2400)}…` : text
      items.push({
        id,
        timestamp,
        kind: role,
        title: role === 'user' ? '你' : '模型回复',
        text: clipped,
        toolName: null,
        status: null,
        durationMs: null,
        exitCode: null,
        filePath: null
      })
    }

    return {
      agentId,
      sessionId: resolvedNativeId,
      orcaSessionId: resolvedOrcaId,
      source: 'journal',
      modelName: meta.modelName,
      effort: meta.effort,
      lastPrompt: meta.lastPrompt,
      items
    }
  } catch {
    return empty
  } finally {
    try {
      db?.close()
    } catch {
      // Ignore close error.
    }
  }
}
