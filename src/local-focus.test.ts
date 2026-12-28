import { assert, test } from 'orca/testing'
import { DatabaseSync } from 'node:sqlite'
import { readJournal, sessionMetadata } from './local-focus.ts'

function withDatabase(assertions: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT);
      CREATE TABLE journal_items(session_id TEXT, item_id TEXT, ordinal INTEGER, hidden INTEGER,
                                 kind TEXT, message_role TEXT, payload_json TEXT);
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
    db.exec(`INSERT INTO journal_items VALUES ('new','long',8,0,'message','assistant',
      '{"body":{"blocks":[{"type":"text","text":"${text}"}]}}')`)
    const preview = readJournal(db, { agentId: 'one', sessionId: 'native', orcaSessionId: 'new' })!.items.at(-1)!
    assert.ok(preview.truncated)
    assert.equal(preview.text.length, 2399)
  })
})
