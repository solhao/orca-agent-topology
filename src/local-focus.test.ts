import { assert, test } from 'orca/testing'
import { DatabaseSync } from 'node:sqlite'
import { chatWorktrees, readJournal, readProfileFocus, sessionMetadata } from './local-focus.ts'

function withDatabase(assertions: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT);
      CREATE TABLE journal_items(session_id TEXT, item_id TEXT, ordinal INTEGER, hidden INTEGER,
                                 kind TEXT, message_role TEXT, payload_json TEXT);
      CREATE TABLE journal_chat_state(session_id TEXT PRIMARY KEY, epoch TEXT, last_sequence INTEGER);
      INSERT INTO journal_chat_state VALUES ('new','epoch',1),('other','epoch',1);
      INSERT INTO agent_session_records VALUES
        ('old', 'native', '{"updatedAt":1,"options":{"model":"old"}}'),
        ('new', 'native', '{"updatedAt":2,"options":{"model":"current","effort":"high"}}'),
        ('broken', 'native', 'not JSON'),
        ('other', 'new', '{"updatedAt":3,"options":{"model":"unrelated"}}');
      INSERT INTO journal_items VALUES
        ('new', 'a', 1, 0, 'message', 'user', '{"observedAt":9,"body":{"blocks":[{"type":"text","text":"hello"}]}}'),
        ('new', 'b', 2, 1, 'message', 'user', '{"body":{"blocks":[{"type":"text","text":"hidden"}]}}'),
        ('new', 'c', 3, 0, 'message', 'assistant', 'broken'),
        ('new', 'd', 4, 0, 'message', 'tool', '{"body":{"blocks":[{"type":"text","text":"tool"}]}}'),
        ('new', 'e', 5, 0, 'message', 'assistant', '{"body":{"blocks":[{"type":"text","text":"ok<environment_context>private</environment_context>"}]}}'),
        ('other', 'f', 6, 0, 'message', 'assistant', '{"body":{"blocks":[{"type":"text","text":"other"}]}}');
    `)
    db.exec(`
      ALTER TABLE journal_items ADD COLUMN epoch TEXT DEFAULT 'epoch';
      ALTER TABLE journal_items ADD COLUMN root INTEGER DEFAULT 1;
      ALTER TABLE journal_items ADD COLUMN producer_agent_id TEXT;
      ALTER TABLE journal_items ADD COLUMN producer_parent_ref TEXT;
    `)
    assertions(db)
  } finally {
    db.close()
  }
}

test('local metadata resolves exact IDs before aliases and batches without dropping the 81st id', () => {
  withDatabase(db => {
    const ids = [...Array.from({ length: 80 }, (_, i) => String(i)), 'native', 'new']
    const map = sessionMetadata(db, ids)
    assert.equal(map.get('new')?.modelName, 'current')
    assert.equal(map.get('native')?.orcaSessionId, 'new')
    assert.equal(map.get('native')?.effort, 'high')
  })
})

test('native-only journal reads use the same mapping and never mix hidden, tool or conflicting records', () => {
  withDatabase(db => {
    const query = { agentId: 'one', sessionId: 'native', orcaSessionId: null }
    const result = readJournal(db, query)!
    assert.equal(result.orcaSessionId, 'new')
    assert.deepEqual(result.items.map(item => item.text), ['hello', 'ok'])
    assert.equal(result.items[0]?.timestamp, 9)
    assert.deepEqual(readJournal(db, { ...query, orcaSessionId: 'new' }), result)
    assert.equal(readJournal(db, { ...query, orcaSessionId: 'other' }), null)
    assert.equal(readJournal(db, { ...query, sessionId: 'absent' }), null)
    db.exec('DROP TABLE journal_items')
    assert.throws(() => readJournal(db, query))
  })
})

test('journal marks long previews and does not leave a broken surrogate at the cutoff', () => {
  withDatabase(db => {
    const text = 'x'.repeat(2399) + '🙂'
    db.exec(`INSERT INTO journal_items(session_id,item_id,ordinal,hidden,kind,message_role,payload_json) VALUES ('new','long',8,0,'message','assistant',
      '{"body":{"blocks":[{"type":"text","text":"${text}"}]}}')`)
    const preview = readJournal(db, { agentId: 'one', sessionId: 'native', orcaSessionId: 'new' })!.items.at(-1)!
    assert.ok(preview.truncated)
    assert.equal(preview.text.length, 2399)
  })
})

test('profile reads track the active split group rather than the stale worktree fallback', () => {
  withDatabase(db => {
    db.exec(`
      CREATE TABLE profile_state_document_parts(domain TEXT, part_key TEXT, payload TEXT);
      INSERT INTO profile_state_document_parts VALUES
        ('workspaceSession','["activeWorktreeId"]','"ws"'),
        ('workspaceSession','["activeGroupIdByWorktree","ws"]','"right"'),
        ('workspaceSession','["activeTabIdByWorktree","ws"]','"a"'),
        ('workspaceSession','["tabGroups","ws"]','[{"id":"left","activeTabId":"a"},{"id":"right","activeTabId":"b"}]'),
        ('workspaceSession','["unifiedTabs","ws"]','[{"id":"a","entityId":"first","contentType":"agent-session"},
          {"id":"b","entityId":"second","contentType":"agent-session"}]');
    `)
    assert.deepEqual(chatWorktrees(db), ['ws'])
    assert.equal(readProfileFocus(db)?.orcaSessionId, 'second')
    db.exec(`UPDATE profile_state_document_parts SET payload = '"left"' WHERE part_key LIKE '%activeGroupIdByWorktree%'`)
    assert.equal(readProfileFocus(db)?.orcaSessionId, 'first')
  })
})
