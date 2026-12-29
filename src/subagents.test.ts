import { assert, test } from 'orca/testing'
import { DatabaseSync } from 'node:sqlite'
import { readJournal } from './local-focus.ts'
import { historyParents, SubagentIndex } from './subagents.ts'
import { AgentDirectory, historicalWorkspaces } from './agents.ts'
import { buildTopologyGraph, collectLineageIds, navigateGraphKey, timelineGroups } from './model.ts'
import type { TopologySnapshot, WorkspaceRecord } from './protocol.ts'

const request = { agentId: 'a', sessionId: 'native', orcaSessionId: 'parent' }
const child = { id: 'a', epoch: 'current' }

function fixture(run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE journal_chat_state(session_id TEXT, epoch TEXT, last_sequence INTEGER, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_records(session_id TEXT, adopted_native_id TEXT, record_json TEXT);
      CREATE TABLE journal_items(session_id TEXT, epoch TEXT, item_id TEXT, ordinal INTEGER, hidden INTEGER, root INTEGER,
        producer_agent_id TEXT, producer_parent_ref TEXT, kind TEXT, message_role TEXT, payload_json TEXT,
        sequence INTEGER DEFAULT 1, sequence_index INTEGER DEFAULT 0);
      CREATE TABLE journal_item_subagent_names(session_id TEXT, epoch TEXT, item_id TEXT, subagent_id TEXT, hidden INTEGER);
      INSERT INTO journal_chat_state VALUES ('parent','current',1,'ws',30), ('other','current',1,'ws',35);
      INSERT INTO agent_session_records VALUES
        ('parent','native','{"location":{"executionHostId":"local","workspaceId":"ws"},"provider":"codex","conversationName":"Test"}'),
        ('other','other','{"location":{"executionHostId":"ssh:remote","workspaceId":"ws"}}');
      INSERT INTO journal_item_subagent_names VALUES ('parent','current','aa','a',0),
        ('parent','current','bb','b',0), ('parent','current','cc','c',0), ('other','current','aa','a',0);
      INSERT INTO journal_items(session_id,epoch,item_id,ordinal,hidden,root,producer_agent_id,producer_parent_ref,kind,message_role,payload_json) VALUES
        ('parent','current','aa',1,0,1,NULL,NULL,'message','system','{"body":{"blocks":[{"type":"subagent","id":"a","label":"A","state":"completed","startedAt":1}]}}'),
        ('other','current','aa',1,0,1,NULL,NULL,'message','system','{"body":{"blocks":[{"type":"subagent","id":"a","label":"Other","state":"completed"}]}}'),
        ('parent','current','bb',2,0,1,NULL,NULL,'message','system','{"body":{"blocks":[{"type":"subagent","id":"b","label":"B","state":"working","startedAt":2}]}}'),
        ('parent','current','cc',3,0,1,NULL,NULL,'message','system','{"body":{"blocks":[{"type":"subagent","id":"c","label":"C","state":"failed","startedAt":3,"lastMessage":"Summary"}]}}'),
        ('parent','current','parent',4,0,1,NULL,NULL,'message','user','{"body":{"blocks":[{"type":"text","text":"parent"}]}}'),
        ('parent','current','own',5,0,0,'a',NULL,'message','assistant','{"body":{"blocks":[{"type":"text","text":"own"}]}}'),
        ('parent','current','tool',6,0,0,'a',NULL,'tool-call',NULL,'{"body":{"name":"Read","state":"completed","input":"private","output":"private"}}'),
        ('parent','current','sibling',7,0,0,'b',NULL,'message','assistant','{"body":{"blocks":[{"type":"text","text":"sibling"}]}}'),
        ('parent','current','hidden',8,1,0,'a',NULL,'message','assistant','{"body":{"blocks":[{"type":"text","text":"hidden"}]}}'),
        ('parent','current','reasoning',9,0,0,'a',NULL,'message','reasoning','{"body":{"blocks":[{"type":"text","text":"private"}]}}'),
        ('parent','old','stale',10,0,0,'a',NULL,'message','assistant','{"body":{"blocks":[{"type":"text","text":"old"}]}}'),
        ('other','current','other',11,0,0,'a',NULL,'message','assistant','{"body":{"blocks":[{"type":"text","text":"other"}]}}'),
        ('parent','current','orphan',12,0,1,NULL,'unknown','message','assistant','{"body":{"blocks":[{"type":"text","text":"orphan"}]}}');
    `)
    run(db)
  } finally {
    db.close()
  }
}

test('only the current visible producer owns a reply; tool arguments, outputs and reasoning stay private', () => {
  fixture(db => {
    assert.deepEqual(readJournal(db, request)?.items.map(i => i.text), ['parent'])
    assert.deepEqual(readJournal(db, { ...request, child })?.items.map(i => i.text), ['own', 'Read · 完成'])
    assert.deepEqual(readJournal(db, { ...request, child: { ...child, id: 'b' } })?.items.map(i => i.text), ['sibling'])
    assert.equal(readJournal(db, { ...request, child: { ...child, id: 'c' } })?.items[0]?.kind, 'summary')
    assert.equal(readJournal(db, { ...request, child: { ...child, epoch: 'old' } }), null)
    assert.equal(readJournal(db, { ...request, child: { ...child, id: 'missing' } }), null)
    db.exec("UPDATE journal_item_subagent_names SET hidden=1 WHERE subagent_id='a'")
    assert.equal(readJournal(db, { ...request, child }), null)
  })
})

test('long child histories page independently and never displace parent messages', () => {
  fixture(db => {
    db.exec(`
      WITH RECURSIVE seq(i) AS (SELECT 20 UNION ALL SELECT i+1 FROM seq WHERE i<100)
      INSERT INTO journal_items(session_id,epoch,item_id,ordinal,hidden,root,producer_agent_id,kind,message_role,payload_json)
      SELECT 'parent','current','m'||i,i,0,0,'a','message','assistant','{"body":{"blocks":[{"type":"text","text":"ok"}]}}' FROM seq
    `)
    const tail = readJournal(db, { ...request, child })!
    const head = readJournal(db, { ...request, child, before: tail.before })!
    assert.equal(tail.items.length, 60)
    assert.equal(head.before, undefined)
    assert.equal(new Set([...head.items, ...tail.items].map(i => i.id)).size, 83)
    assert.deepEqual(readJournal(db, request)?.items.map(i => i.text), ['parent'])
  })
})

test('local history parents, chronological grouping, completion and reactivation preserve graph ownership', () => {
  fixture(db => {
    const parents = historyParents(db)
    assert.equal(parents.length, 1)
    const ws: WorkspaceRecord = {
      name: 'Workspace', id: 'ws', projectId: 'project', projectName: 'Project', path: 'fixtures/work',
      focused: true, terminalCount: 0, lastActivityAt: null, kind: 'folder', hostId: 'local',
      rawState: 'inactive', unread: false, branch: null
    }
    const dir = new AgentDirectory()
    assert.equal(dir.merge([{ ...ws, hostId: 'ssh:test' }], new Map(), [], 1, parents).length, 0)
    const agents = dir.merge([ws], new Map(), [], 1, parents)
    const parent = agents[0]!
    const index = new SubagentIndex()
    const build = () => {
      parent.subagents = index.read(db, ['parent']).get('parent')
      const snapshot: TopologySnapshot = {
        agents, projects: [], workspaces: [ws], warnings: [], timeline: [], generatedAt: 1,
        counts: { workspaces: 1, projects: 1, liveAgents: 0, working: 0, done: 0, attention: 0, history: 1 },
        focusedAgentId: null, focusedWorkspaceId: 'ws'
      }
      return buildTopologyGraph(snapshot, { activeOnly: true, includeHistory: true, filter: 'all' })
    }
    const graph = build()
    const nodes = graph.columns[3]
    assert.deepEqual(nodes.map(n => n.title), ['A', 'B', 'C'])
    assert.deepEqual(timelineGroups(nodes).map(g => g.live), [false, true, false])
    assert.equal(navigateGraphKey(graph, nodes[1]!.id, 'ArrowLeft'), 'agent:' + parent.id)
    assert.equal(collectLineageIds(graph, nodes[1]!.id).size, 4)
    assert.equal(graph.columns[2].length, 1)
    db.exec("UPDATE journal_items SET payload_json=replace(payload_json,'working','completed') WHERE item_id='bb'; UPDATE journal_chat_state SET last_sequence=2")
    assert.equal(timelineGroups(build().columns[3]).length, 1)
    db.exec("UPDATE journal_items SET payload_json=replace(payload_json,'completed','working') WHERE item_id='bb'; UPDATE journal_chat_state SET last_sequence=3")
    assert.deepEqual(timelineGroups(build().columns[3]).map(g => g.live), [false, true, false])
  })
})

test('closed worktrees are history-only and require the exact local project', () => {
  fixture(db => {
    const parent = { ...historyParents(db)[0]!, worktreeId: 'repo::fixtures/work/old' }
    const project = { id: 'repo', name: 'Dev', path: 'fixtures/src', kind: 'git' as const, hostId: 'local', hidden: false }
    const workspaces = historicalWorkspaces([project], [], [parent, parent])
    assert.equal(workspaces.length, 1)
    assert.equal(historicalWorkspaces([{ ...project, id: 'other' }], [], [parent]).length, 0)
    assert.equal(historicalWorkspaces([{ ...project, hostId: 'ssh:test' }], [], [parent]).length, 0)
    const agents = new AgentDirectory().merge(workspaces, new Map(), [], 1, [parent])
    assert.equal(agents.length, 1)
    assert.equal(agents[0]?.isHistoryOnly, true)
    const snapshot: TopologySnapshot = {
      agents, projects: [project], workspaces, warnings: [], timeline: [], generatedAt: 1,
      counts: { workspaces: 0, projects: 1, liveAgents: 0, working: 0, done: 0, attention: 0, history: 1 },
      focusedAgentId: null, focusedWorkspaceId: null
    }
    const base = { activeOnly: false, filter: 'all' as const }
    assert.equal(buildTopologyGraph(snapshot, { ...base, includeHistory: false }).columns[1].length, 0)
    const graph = buildTopologyGraph(snapshot, { ...base, includeHistory: true })
    assert.equal(graph.columns[1][0]?.roleLabel, '历史工作区')
    assert.equal(graph.columns[2][0]?.agent?.orcaSessionId, parent.orcaSessionId)
  })
})
