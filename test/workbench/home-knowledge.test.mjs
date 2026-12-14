import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { homeKnowledge } from '../../src/workbench/queries/home-knowledge.mjs';

const ontology = { kind: 'ontology', id: 'ops', name: '示例业务本体' };
const dates = ['2026-04-08', '2026-04-09', '2026-04-10'];
const now = new Date('2026-04-11T04:00:00Z');
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE audit(generation INTEGER,action TEXT,record_id TEXT,created_at TEXT);
    CREATE TABLE proposals(id TEXT,payload TEXT,ontology TEXT,state TEXT,updated_at TEXT);
    INSERT INTO audit VALUES
    (1,'batch','b','2026-03-01T12:00:00Z'),
    (2,'reset-ontology','ops','2026-04-01T08:00:00Z'),
    (3,'batch','a','2026-04-07T15:59:59Z'),
    (4,'batch','b','2026-04-07T16:00:00Z'),
    (5,'reset-ontology','other','2026-04-08T10:00:00Z'),
    (6,'batch','b','2026-04-09T01:00:00Z'),
    (7,'batch','c','2026-04-10T00:00:00Z'),
    (7,'batch','other-claim','2026-04-10T00:00:00Z'),
    (8,'batch','later','2026-04-10T16:00:00Z');`);
  const claim = (id, claimType = 'fact', ontologyId = 'ops') => ({
    id,
    kind: 'claim',
    claimType,
    ontologyId,
    state: 'adopted',
    text: id,
  });
  const records = [
    ontology,
    claim('a', 'term'),
    claim('b', 'relation'),
    claim('c'),
    claim('later'),
    claim('missing'),
    claim('other-claim', 'fact', 'other'),
  ];
  return { db, snapshot: { records }, organizationBooks: () => [], data: { remote: false } };
}

test('首页知识按本轮首次发布时间计数，含期初存量，补齐空白日，不提前计入以后的发布', t => {
  const store = fixture(t);
  const result = homeKnowledge(store, ontology, dates, { start: dates[2] }, now, 'v1');
  assert.equal(result.undated, 1);
  assert.deepEqual(
    result.rows.map(r => [r.date, r.added, r.total]),
    [
      [dates[0], 1, 2],
      [dates[1], 0, 2],
      [dates[2], 1, 3],
    ]
  );
  assert.deepEqual(result.totals, {
    added: 1,
    total: 3,
    fact: 2,
    relation: 1,
    usable: 3,
    pending: 0,
  });
  assert.equal(
    homeKnowledge(store, ontology, dates, { start: dates[0] }, now, 'v1').totals.added,
    2
  );
  assert.equal(homeKnowledge(store, null, dates, {}, now), null);
});

test('新候选不计入库，已有知识出现待核实修订后刷新可用数，原发布日期不变', t => {
  const store = fixture(t);
  const query = revision =>
    homeKnowledge(store, ontology, dates, { start: dates[0] }, now, revision);
  const before = query('v1');
  const draft = { ...store.snapshot.records.find(r => r.id === 'c'), text: '待核实的修订' };
  store.db
    .prepare("INSERT INTO proposals VALUES ('change',?,'ops','pending','2026-04-11')")
    .run(JSON.stringify({ records: [draft, { ...draft, id: 'new' }] }));
  const after = query('v2');
  assert.deepEqual(after.totals, { ...before.totals, usable: 2, pending: 1 });
  assert.equal(after.rows[2].pending, 1);
  assert.equal(after.rows[2].added, 1);
  assert.doesNotMatch(JSON.stringify(after), /待核实的修订/);
});
