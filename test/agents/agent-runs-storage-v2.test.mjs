import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { AgentRuntime } from '../../src/workbench/agents/agent-runtime.mjs';
import { incompatibleCandidateIds } from '../../src/workbench/agents/agent-review-flow.mjs';

function makeStore(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-runs-v2-'));
  const store = new KnowledgeStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}

test('migrates legacy agent_runs into agent_run_snapshots and indexed scalar columns', t => {
  const { store } = makeStore(t);
  const now = new Date().toISOString();
  store.db.exec(`
    CREATE TABLE agent_runs(
      id TEXT PRIMARY KEY,
      ontology TEXT NOT NULL,
      status TEXT NOT NULL,
      request_key TEXT UNIQUE NOT NULL,
      request_hash TEXT NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const legacyPayload = {
    ontologyId: 'ops',
    epoch: 3,
    legacy: false,
    threadId: 'exec-thread-1',
    qualityReview: { threadId: 'review-thread-1', verdict: 'passed' },
    gaps: [
      { kind: 'term', term: 'GMV', sourceId: 's1', snapshotId: 'snap1' },
      { kind: 'missing', description: 'other' },
    ],
    baseRecords: [{ id: 'ops', kind: 'ontology', name: 'Ops' }],
    sourceVersions: [{ id: 's1', snapshotId: 'snap1' }],
    materialManifest: { versions: [{ sourceId: 's1', snapshotId: 'snap1' }] },
    sharedPeople: [{ id: 'p1', name: 'Alice' }],
  };
  store.db
    .prepare('INSERT INTO agent_runs VALUES(?,?,?,?,?,?,?,?)')
    .run(
      'run-legacy-1',
      'ops',
      'completed',
      'req-1',
      'hash-1',
      JSON.stringify(legacyPayload),
      now,
      now
    );

  const repo = new AgentRepository(store, { recover: false });

  // Snapshot keys moved out of agent_runs.payload into agent_run_snapshots
  const rawRow = store.db
    .prepare(
      'SELECT payload, epoch, legacy, revoked_material, archived_at, has_distinct_review, term_gaps_json FROM agent_runs WHERE id=?'
    )
    .get('run-legacy-1');
  const light = JSON.parse(rawRow.payload);
  assert.equal(light.baseRecords, undefined);
  assert.equal(light.sourceVersions, undefined);
  assert.equal(light.materialManifest, undefined);
  assert.equal(light.sharedPeople, undefined);
  assert.equal(rawRow.epoch, 3);
  assert.equal(rawRow.legacy, 0);
  assert.equal(rawRow.revoked_material, 0);
  assert.equal(rawRow.archived_at, '');
  assert.equal(rawRow.has_distinct_review, 1);
  assert.deepEqual(JSON.parse(rawRow.term_gaps_json), [
    { kind: 'term', term: 'GMV', sourceId: 's1', snapshotId: 'snap1' },
  ]);

  // getRun returns full merged object including snapshots
  const full = repo.getRun('run-legacy-1');
  assert.equal(full.baseRecords.length, 1);
  assert.equal(full.sourceVersions[0].snapshotId, 'snap1');
  assert.equal(full.materialManifest.versions.length, 1);
  assert.equal(full.sharedPeople[0].name, 'Alice');

  // listRuns defaults to lightweight rows without heavy snapshot blobs
  const listed = repo.listRuns({ ontologyId: 'ops' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'run-legacy-1');
  assert.equal(listed[0].baseRecords, undefined);

  // Direct SQL UPDATE on payload triggers scalar column sync
  const updatedPayload = {
    ...light,
    legacy: true,
    archivedAt: now,
    revokedMaterial: { sourceId: 's1' },
  };
  store.db
    .prepare('UPDATE agent_runs SET payload=? WHERE id=?')
    .run(JSON.stringify(updatedPayload), 'run-legacy-1');
  const synced = store.db
    .prepare('SELECT legacy, archived_at, revoked_material FROM agent_runs WHERE id=?')
    .get('run-legacy-1');
  assert.equal(synced.legacy, 1);
  assert.equal(synced.archived_at, now);
  assert.equal(synced.revoked_material, 1);
  assert.equal(repo.listRuns({ ontologyId: 'ops' }).length, 0);
});

test('updateRun preserves snapshots without rewriting them and allows concurrency up to 24', t => {
  const { root, store } = makeStore(t);
  const runtime = new AgentRuntime(store, null, {
    codeRoot: process.cwd(),
    automatic: false,
    concurrency: 24,
  });
  t.after(() => runtime.close());
  assert.equal(runtime.concurrencyLimit(), 24);
  assert.throws(
    () =>
      new AgentRuntime(store, null, {
        codeRoot: process.cwd(),
        automatic: false,
        concurrency: 25,
      }),
    { status: 400 }
  );

  store.publish([{ id: 'ops', kind: 'ontology', name: '测试本体', body: '' }]);
  const ontologyId = 'ops';
  const run = runtime.repo.createRun({ ontologyId, sourceIds: [] });
  runtime.repo.updateRun(run.id, {
    status: 'running',
    baseRecords: [{ id: ontologyId, kind: 'ontology' }],
    sourceVersions: [{ id: 'src-a', snapshotId: 'a'.repeat(64) }],
    gaps: [{ kind: 'term', term: 'ROI', sourceId: 'src-a' }],
  });
  // Phase-only update should not lose snapshot or term_gaps_json
  runtime.repo.updateRun(run.id, { phase: '正在核对' });
  const fetched = runtime.repo.getRun(run.id);
  assert.equal(fetched.phase, '正在核对');
  assert.equal(fetched.baseRecords.length, 1);
  assert.equal(fetched.sourceVersions.length, 1);

  const row = store.db.prepare('SELECT term_gaps_json FROM agent_runs WHERE id=?').get(run.id);
  assert.equal(JSON.parse(row.term_gaps_json)[0].term, 'ROI');

  // incompatibleCandidateIds works cleanly with materialized active runs
  assert.equal(incompatibleCandidateIds(store.db, ontologyId).size, 0);
  assert.ok(root);
});
