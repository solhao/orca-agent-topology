import { createHash } from 'node:crypto'
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { readChildJournal } from './subagents.ts'
import type { SessionDetailRequest, SessionDetailResponse, SessionTimelineItem } from './protocol.ts'

export interface LocalFocusInfo {
  worktreeId: string | null
  activeTabId: string | null
  orcaSessionId: string | null
  nativeSessionId: string | null
  terminalId: string | null
  tabLabel: string | null
  // Only populated for the exact chat and local workspace in the active profile.
  chat?: { provider: string; state: 'working' | 'done'; at: number }
}

export interface SessionRecordMeta {
  location: { executionHostId: string; workspaceId: string } | null
  provider: string | null
  name: string | null
  createdAt: number | null
  turn: { state: 'working' | 'done'; at: number; outcome: string | null } | null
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

export function resolveOrcaDataDir(): string | null {
  if (process.env.ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB === '1') return null
  const explicit = process.env.ORCA_USER_DATA_PATH?.trim()
  // Require the host-supplied user data directory so a non-default Orca
  // instance never silently falls back to another instance's databases.
  return explicit && isAbsolute(explicit) ? explicit : null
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
  // Turn activity is not a tab switch.
  return JSON.stringify([info.worktreeId, info.activeTabId, info.orcaSessionId, info.nativeSessionId, info.terminalId])
}

// Chat tabs are not terminals. Orca can report an open, settled chat's
// workspace as inactive with zero terminals and no recent history entry.
export interface ChatTab {
  worktreeId: string
  session: string
  title: string | null
  custom?: boolean
}

export interface ProfileChats {
  tabs: ChatTab[]
  homes: Set<string>
}

export function profileChats(db: DatabaseSync): ProfileChats {
  const tabs: ChatTab[] = []
  const homes = new Set<string>()
  db.exec('BEGIN')
  try {
    const rows = db.prepare(`SELECT part_key, payload FROM profile_state_document_parts
      WHERE domain = 'workspaceSession' AND part_key LIKE '["unifiedTabs",%'`).all()
    for (const row of rows) {
      const worktreeId = parseJson<unknown[]>(row.part_key)?.[1]
      const items = parseJson<ProfileTab[]>(row.payload)
      if (typeof worktreeId !== 'string' || !Array.isArray(items)) continue
      for (const tab of items) {
        if (tab?.contentType !== 'agent-session' || (tab.executionHostId && tab.executionHostId !== 'local') ||
          (tab.worktreeId && tab.worktreeId !== worktreeId)) continue
        const session = chatSession(tab)
        if (!session) continue
        const title = [tab.customLabel, tab.label].find(t => typeof t === 'string' && t.trim())
        tabs.push({ worktreeId, session, title: title ? prefix(title.trim(), 160) : null,
          custom: typeof tab.customLabel === 'string' && !!tab.customLabel.trim() })
      }
    }
    // Group origin is metadata, not a display name. Older profiles retained
    // the thread-home- prefix even when they normalized the origin to manual.
    try {
      const doc = db.prepare('SELECT payload FROM profile_state_documents WHERE domain = ?')
      const groups = parseJson<{ id: string; createdFrom?: string }[]>(doc.get('projectGroups')?.payload)
      const folders = parseJson<{ id: string; projectGroupId: string; connectionId?: string }[]>(doc.get('folderWorkspaces')?.payload)
      const ids = new Set(Array.isArray(groups) ? groups.filter(g => g?.createdFrom === 'thread-home').map(g => g.id) : [])
      if (Array.isArray(folders)) for (const f of folders) {
        if (f?.id && !f.connectionId && typeof f.projectGroupId === 'string' &&
            (ids.has(f.projectGroupId) || f.projectGroupId.startsWith('thread-home-'))) homes.add('folder:' + f.id)
      }
    } catch { /* A profile without folder workspaces can still have chats. */ }
    return { tabs, homes }
  } finally { db.exec('ROLLBACK') }
}

export async function readLocalChats(): Promise<ProfileChats> {
  const dir = resolveOrcaDataDir()
  const path = dir && join(resolveActiveProfileDir(dir), 'profile-state.db')
  return (path && await readDatabase(path, profileChats)) || { tabs: [], homes: new Set() }
}

interface ProfileTab {
  id?: string
  entityId?: string
  groupId?: string
  worktreeId?: string
  executionHostId?: string
  contentType?: string
  label?: string | null
  customLabel?: string | null
  createdAt?: number
}

function chatSession(tab: ProfileTab): string | null {
  if (tab.contentType !== 'agent-session') return null
  return (typeof tab.entityId === 'string' && tab.entityId) ||
    (typeof tab.id === 'string' && tab.id.startsWith('structured-agent-session-') ? tab.id.slice('structured-agent-session-'.length) || null : null)
}

// Store only opaque matching keys. A saved key is never a journal lookup
// key: the current profile must independently supply the matching front tab.
function fingerprint(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

export class SplitFocus {
  private readonly entries = new Map<string, string>()
  private readonly changed: () => void

  constructor(changed: () => void = () => {}) {
    this.changed = changed
  }

  restore(saved: unknown): void {
    if (!Array.isArray(saved)) return
    for (const row of saved.slice(-128)) {
      if (Array.isArray(row) && row.length === 2 && row.every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))) {
        this.entries.set(row[0], row[1])
      }
    }
  }

  snapshot(): string[][] { return [...this.entries] }

  resolve(profile: string, workspace: string, active: ProfileTab | undefined, visible: ProfileTab[]): ProfileTab | undefined {
    const scope = fingerprint(profile, workspace)
    const identity = (t: ProfileTab) => fingerprint(scope, t.id, chatSession(t), t.createdAt)
    const previous = this.entries.get(scope)
    const explicit = active && visible.includes(active) ? active : undefined
    const remembered = !explicit && previous ? visible.find(t => identity(t) === previous) : undefined
    const next = explicit ? identity(explicit) : remembered ? previous : undefined
    if (next !== previous) {
      this.entries.delete(scope)
      if (next) this.entries.set(scope, next)
      if (this.entries.size > 128) this.entries.delete(this.entries.keys().next().value!)
      this.changed()
    }
    return remembered
  }
}

export async function readLocalActiveFocus(memory?: SplitFocus): Promise<LocalFocusInfo | null> {
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return null
  const profileDbPath = join(resolveActiveProfileDir(dataDir), 'profile-state.db')
  const focus = await readDatabase(profileDbPath, db => readProfileFocus(db, memory, profileDbPath)).catch(() => null)
  if (focus?.orcaSessionId) {
    await readDatabase(join(dataDir, 'agent-session-domain.db'), db => {
      const row = db.prepare('SELECT adopted_native_id, record_json FROM agent_session_records WHERE session_id = ?').get(focus.orcaSessionId)
      focus.nativeSessionId = typeof row?.adopted_native_id === 'string' ? row.adopted_native_id || null : null
      const record = parseJson<{
        location?: { executionHostId?: string; workspaceId?: string }
        provider?: string
        lastTurn?: { state?: string; at?: number }
      }>(row?.record_json)
      const turn = record?.lastTurn
      if (record?.location?.executionHostId === 'local' && record.location.workspaceId === focus.worktreeId &&
          typeof record.provider === 'string' && typeof turn?.at === 'number' &&
          (turn.state === 'open' || turn.state === 'settled')) {
        focus.chat = { provider: record.provider, state: turn.state === 'open' ? 'working' : 'done', at: turn.at }
      }
    }).catch(() => null)
  }
  return focus
}

export function readProfileFocus(db: DatabaseSync, memory?: SplitFocus, profile = ''): LocalFocusInfo | null {
  // Workspace, group and tab are separate rows. Never mix two commits.
  db.exec('BEGIN')
  try {
    return readActiveTab(db, memory, profile)
  } finally {
    db.exec('ROLLBACK')
  }
}

function readActiveTab(db: DatabaseSync, memory: SplitFocus | undefined, profile: string): LocalFocusInfo | null {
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
  const groups = parseJson<Array<{ id?: string; worktreeId?: string; activeTabId?: string | null }>>(groupsRow?.payload) ?? []
  const activeGroup = activeGroupId ? groups.find(group => group.id === activeGroupId)
    : groups.length === 1 ? groups[0] : undefined
  let activeTabId = typeof activeGroup?.activeTabId === 'string' ? activeGroup.activeTabId : null

  if (!activeTabId) {
    const fallbackTabRow = partStmt.get(JSON.stringify(['activeTabIdByWorktree', worktreeId]))
    activeTabId = parseJson<string>(fallbackTabRow?.payload)
  }

  const tabsRow = partStmt.get(JSON.stringify(['unifiedTabs', worktreeId]))
  const tabs = parseJson<ProfileTab[]>(tabsRow?.payload)
  if (Array.isArray(tabs)) {
    const local = (t: ProfileTab) => (!t.executionHostId || t.executionHostId === 'local') &&
      (!t.worktreeId || t.worktreeId === worktreeId)
    const active = tabs.find(t => t.id === activeTabId)
    const visible = groups.flatMap(group => {
      if (!group.id || !group.activeTabId || (group.worktreeId && group.worktreeId !== worktreeId)) return []
      return tabs.filter(t => t.id === group.activeTabId && t.contentType === 'agent-session' &&
        (!t.groupId || t.groupId === group.id) && local(t) && chatSession(t))
    })
    // Only a directly focused chat updates the preference. Following the
    // sole visible chat from an editor must not manufacture a preference.
    const direct = activeGroup?.activeTabId === active?.id ? active : undefined
    const remembered = memory?.resolve(profile, worktreeId, direct, visible)
    if (active && !local(active)) return null
    let tab = active
    if (active?.contentType === 'editor' || active?.contentType === 'browser') {
      tab = remembered ?? (visible.length === 1 ? visible[0] : active)
    }
    // A removed tab can linger in tabGroups for one more commit. Never
    // recreate that chat from the stale tab id or from its journal record.
    activeTabId = tab?.id ?? null
    if (tab) {
      tabLabel = (tab.customLabel ?? tab.label ?? null) || null
      orcaSessionId = chatSession(tab)
      if (tab.contentType === 'terminal') terminalId = tab.entityId || activeTabId
    }
  } else {
    if (!tabsRow) memory?.resolve(profile, worktreeId, undefined, [])
    activeTabId = null
  }
  return { worktreeId, activeTabId, orcaSessionId, nativeSessionId: null, terminalId, tabLabel }
}

export function watchLocalFocus(onChange: () => void): { dispose(): void } {
  const dataDir = resolveOrcaDataDir()
  if (!dataDir) return { dispose() {} }
  return watchDatabase(resolveActiveProfileDir(dataDir), 'profile-state.db', onChange)
}

export function watchJournal(onChange: () => void): { dispose(): void } {
  const dir = resolveOrcaDataDir()
  return dir ? watchDatabase(dir, 'agent-session-domain.db', onChange) : { dispose() {} }
}

export async function withJournal<T>(read: (db: DatabaseSync) => T): Promise<T | null> {
  const dir = resolveOrcaDataDir()
  if (!dir) return null
  return readDatabase(join(dir, 'agent-session-domain.db'), db => {
    db.exec('BEGIN')
    try {
      return read(db)
    } finally {
      db.exec('ROLLBACK')
    }
  })
}

function watchDatabase(profileDir: string, file: string, onChange: () => void): { dispose(): void } {
  if (!existsSync(profileDir)) return { dispose() {} }

  // On macOS a directory watch may see WAL creation/removal but none of
  // the commits while SQLite keeps the file open. Watch the inodes directly
  // and use the directory to pick up replacements after checkpoint/rename.
  const files = [file, file + '-wal']
  const watchers = new Map<string, FSWatcher>()
  let disposed = false

  function attach(name: string): void {
    if (disposed || watchers.has(name)) return
    const path = name ? join(profileDir, name) : profileDir
    if (!existsSync(path)) return
    try {
      const watcher = watch(path, (event, filename) => {
        if (disposed || watchers.get(name) !== watcher) return
        if (!name && filename && !files.includes(filename) && filename !== file + '-journal') return
        if (name && event === 'rename') detach()
        if (!name || event === 'rename') files.forEach(attach)
        onChange()
      })
      function detach(): void {
        if (watchers.get(name) === watcher) watchers.delete(name)
        watcher.close()
      }
      watchers.set(name, watcher)
      watcher.on('error', detach)
    } catch {
      // The WAL can disappear between existsSync and watch. A directory
      // event or the visible panel's reconciliation will pick up changes.
    }
  }

  attach('')
  files.forEach(attach)
  return {
    dispose() {
      disposed = true
      for (const watcher of watchers.values()) watcher.close()
      watchers.clear()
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
  let location: SessionRecordMeta['location'] = null
  let turn: SessionRecordMeta['turn'] = null
  let provider: string | null = null
  let name: string | null = null
  let createdAt: number | null = null
  let modelName: string | null = null
  let effort: string | null = null
  let lastPrompt: string | null = null
  try {
    const parsed = JSON.parse(recordJson) as {
      options?: { model?: unknown; effort?: unknown }
      lastTurn?: { prompt?: unknown; at?: unknown; state?: unknown; outcome?: unknown }
      provider?: unknown; createdAt?: unknown; conversationName?: unknown
      location?: SessionRecordMeta['location']
    }
    if (typeof parsed.location?.executionHostId === 'string' && typeof parsed.location.workspaceId === 'string') {
      location = parsed.location
    }
    if (typeof parsed.provider === 'string') provider = parsed.provider
    if (typeof parsed.createdAt === 'number') createdAt = parsed.createdAt
    if (typeof parsed.conversationName === 'string') name = truncateText(parsed.conversationName, 160) || null
    const last = parsed.lastTurn
    if (typeof last?.at === 'number' && (last.state === 'open' || last.state === 'settled')) {
      turn = { state: last.state === 'open' ? 'working' : 'done', at: last.at,
        outcome: typeof last.outcome === 'string' ? last.outcome : null }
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
  return { orcaSessionId: sessionId, nativeSessionId: nativeId, modelName, effort, lastPrompt, location, provider, createdAt, name, turn }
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

  if (request.child) {
    return readChildJournal(db, request, meta.orcaSessionId, extractMessageText, stripInternalMarkup)
  }

  // Scope before LIMIT so child bursts cannot displace the parent's own replies.
  // Scan backwards in batches until 60 displayable messages are collected so
  // empty, image-only, internal-markup-only or directive rows do not starve the feed.
  const PARENT_PAGE_SIZE = 60
  const PARENT_BATCH_SIZE = 100
  const browserCompleteRe = /^::browser-complete\{title="(?:[^"\\\r\n]|\\.)*"\}$/
  const stmt = db.prepare(
    `SELECT item_id, message_role, payload_json, ordinal
     FROM journal_items JOIN journal_chat_state USING (session_id, epoch)
     WHERE session_id = ? AND hidden = 0 AND root = 1 AND producer_agent_id IS NULL
       AND producer_parent_ref IS NULL AND kind = 'message'
       AND message_role IN ('user', 'assistant') AND ordinal < ?
     ORDER BY ordinal DESC LIMIT ?`
  )
  const collected: SessionTimelineItem[] = []
  let before = Number.MAX_SAFE_INTEGER
  while (collected.length < PARENT_PAGE_SIZE) {
    const batch = stmt.all(meta.orcaSessionId, before, PARENT_BATCH_SIZE)
    if (!batch.length) break
    for (const row of batch) {
      const payload = parseJson<{ observedAt?: number; body?: { blocks?: unknown } }>(row.payload_json)
      const text = extractMessageText(payload?.body?.blocks)
      if (!text) continue
      const isUser = row.message_role === 'user'
      if (!isUser && browserCompleteRe.test(text)) continue
      collected.push({
        id: typeof row.item_id === 'string' ? row.item_id : `j-${row.ordinal}`,
        timestamp: typeof payload?.observedAt === 'number' ? payload.observedAt : 0,
        kind: isUser ? 'user' : 'assistant',
        text: prefix(text, 2400),
        truncated: text.length > 2400
      })
      if (collected.length >= PARENT_PAGE_SIZE) break
    }
    if (batch.length < PARENT_BATCH_SIZE) break
    const lastOrdinal = Number(batch[batch.length - 1]!.ordinal)
    if (!Number.isFinite(lastOrdinal) || lastOrdinal >= before) break
    before = lastOrdinal
  }
  const items = collected.reverse()
  return {
    agentId, sessionId: meta.nativeSessionId ?? sessionId, orcaSessionId: meta.orcaSessionId,
    source: 'journal', modelName: meta.modelName, effort: meta.effort, items
  }
}

export async function readSessionDetail(request: SessionDetailRequest): Promise<SessionDetailResponse> {
  const dir = resolveOrcaDataDir()
  if (dir && (request.sessionId || request.orcaSessionId)) {
    try {
      const journal = await withJournal(db => readJournal(db, request))
      if (!journal && request.child) throw new Error('子会话已变更')
      if (journal) return journal
    } catch {
      // Do not leak paths or SQL via the panel bridge. Keep the last valid feed on failure.
      throw new Error('会话日志读取失败')
    }
  }
  return { ...request, source: 'status-only', modelName: null, effort: null, items: [] }
}
