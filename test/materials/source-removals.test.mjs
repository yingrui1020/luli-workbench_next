import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { ProjectStore } from '../../src/workbench/projects/project-store.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { SourceRemovalService } from '../../src/workbench/knowledge/source-removal-service.mjs';
import { MaterialRemovals, historyMs } from '../../src/materials/store/material-removals.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-source-deletion-')),
    dataRoot = join(root, 'materials');
  const service = await startDataService({
    root: dataRoot,
    codeRoot: process.cwd(),
    automatic: false,
  });
  t.after(() => service.close());
  const client = new DataClient({ root: dataRoot, url: 'http://127.0.0.1:' + service.port });
  const file = sha('shared') + '.txt',
    privateFile = sha('private') + '.txt';
  for (const [name, text] of [
    [file, 'shared'],
    [privateFile, 'private'],
  ])
    writeFileSync(join(service.store.rawRoot, 'assets', name), text);
  const save = (id, text, assets = []) => {
    const source = {
      id,
      kind: 'document',
      title: id,
      identity: 'local:' + id,
      capturedAt: new Date().toISOString(),
    };
    return service.store.saveSource(source, {
      source,
      blocks: [{ id: 'b', type: 'paragraph', text }],
      media: [],
      attachments: assets.map(asset => ({ asset, name: asset })),
    });
  };
  const old = save('alpha', '第一版'),
    a = save('alpha', '依据 A', [file, privateFile]),
    b = save('beta', '依据 B'),
    c = save('gamma', '独立的结论', [file]);
  for (const s of [a, b, c])
    service.registry.setSource({ id: s.id, version: 0, role: 'current' }, { actor: 'human' });
  const mirror = new MaterialMirror(root, client);
  await mirror.refresh();
  const store = new KnowledgeStore(join(root, 'ontology'), { dataAccessor: mirror });
  t.after(() => store.close());
  store.mutate({
    action: 'upsert',
    operationId: 'seed-ontology',
    expectedGeneration: store.publication().generation,
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '测试本体',
      body: '测试指南',
      constructionMode: 'manual',
    },
  });
  const ontology = store.snapshot.records.find(r => r.kind === 'ontology');
  for (const s of [a, b, c]) store.linkSource(ontology.id, s.id);
  const evidence = (s, support) => ({
    sourceId: s.id,
    snapshotId: s.snapshotId,
    blockId: 'b',
    support,
  });
  const claim = (id, title, ev) => ({
    kind: 'claim',
    state: 'adopted',
    ontologyId: ontology.id,
    id,
    name: title,
    text: title,
    evidence: ev,
  });
  const claims = [
    claim('sole', '失去依据', [evidence(a, 'full'), evidence(b, 'full')]),
    claim('partial', '需要核对', [evidence(a, 'full'), evidence(c, 'partial')]),
    claim('keep', '独立的结论', [evidence(a, 'full'), evidence(c, 'full')]),
  ];
  const overview =
    '## 评审安排\n\n[失去依据](knowledge:sole) 与 [独立的结论](knowledge:keep)。\n\n## 直接引用\n\n[原文](#source=alpha)。\n\n## 后续\n\n其他事项。';
  store.publish([
    ...store.snapshot.records.map(r =>
      r === ontology ? { ...r, overview, overviewMeta: { revision: 1 } } : r
    ),
    ...claims,
  ]);
  return {
    service,
    client,
    mirror,
    store,
    root,
    a,
    b,
    c,
    old,
    overview,
    file,
    privateFile,
    ontology,
    removals: new SourceRemovalService(store, client),
  };
}

test('跟进旧入口的项目可核对旧版本的原句，删除停止任务，撤销保留手工编辑', async t => {
  const { service, client, store, mirror, a, old } = await fixture(t);
  const alias = 'former-alpha';
  service.store.db.prepare('INSERT INTO source_aliases VALUES(?,?)').run(alias, a.id);
  await mirror.refresh();
  await mirror.prefetchCitation(alias, old.snapshotId);
  const projects = new ProjectStore(store, mirror);
  const command = (action, value) =>
    projects.command(action, { operationId: crypto.randomUUID(), ...value });
  const { id } = command('create', {
    name: '促销周报',
    sources: [alias],
    origin: {
      source: alias,
      version: old.snapshotId,
      block: 'b',
    },
  });
  const progress = command('progress', {
    id,
    expectedVersion: projects.get(id).version,
    title: '采购已确认范围',
    details: '保留人工进展',
    on: '2026-11-20',
  });
  const run = projects.next();
  projects.setRun(run.run, 'running');
  const cited = projects.recordReferences(a.id, old.snapshotId);
  assert.equal(cited.following.length, 1);
  assert.ok(cited.citations.length > 0);
  assert.ok(cited.citations.every(ref => ref.sourceId === alias && ref.blockId === 'b'));
  assert.equal(projects.recordReferences(a.id, a.snapshotId).citations.length, 0);
  const removals = new SourceRemovalService(store, client, { projects });
  const sourceIds = [alias];
  const preview = await removals.handle({ action: 'preview', sourceIds });
  assert.deepEqual(preview.projects[0].following, [alias]);
  assert.equal(preview.projects[0].references.length, cited.citations.length);
  assert.ok(preview.projects[0].tasks.some(task => task.id === run.run.id));
  const operation = 'remove-project-material';
  await removals.handle({ action: 'delete', id: operation, sourceIds, stamp: preview.stamp });
  const after = projects.detail(id);
  assert.deepEqual(after.sources, []);
  assert.ok(after.history.find(e => e.id === progress.eventId));
  assert.equal(
    after.history.flatMap(e => e.refs).filter(ref => ref.removedBy === operation).length,
    cited.citations.length
  );
  assert.equal(after.runs.find(r => r.id === run.run.id).status, 'cancelled');
  assert.equal(projects.next(), null);
  command('progress', {
    id,
    expectedVersion: after.version,
    eventId: progress.eventId,
    title: '采购已确认并签字',
    details: '删除后人工补充',
    on: '2026-11-20',
  });
  await removals.handle({ action: 'undo', id: operation });
  projects.finish(run.run, run.project, []);
  const restored = projects.detail(id);
  assert.ok(restored.sources.includes(alias));
  assert.equal(restored.history.find(e => e.id === progress.eventId).details, '删除后人工补充');
  assert.equal(
    projects.recordReferences(a.id, old.snapshotId).citations.length,
    cited.citations.length
  );
  assert.equal(restored.runs.filter(r => r.id === run.run.id && r.status === 'queued').length, 1);
});

test('single confirmation removes the union, updates actual knowledge and overview, and restores it once', async t => {
  const { service, client, mirror, store, a, b, c, old, overview, ontology, removals } =
    await fixture(t);
  const task = service.pipeline.create({ requestId: 'queued-batch', sourceIds: [a.id, c.id] });
  const manifest = await client.request('/v1/consumer/manifest', { requestId: 'frozen' });
  const args = { sourceIds: [a.id, b.id, a.id] },
    preview = await removals.handle({ action: 'preview', ...args });
  assert.equal(preview.records, 3);
  assert.equal(preview.sources.length, 2);
  assert.equal(preview.files, 2);
  assert.equal(preview.queued, 1);
  const input = { ...args, id: 'delete-batch', stamp: preview.stamp, action: 'delete' };
  const result = await removals.handle(input);
  assert.equal(result.claims.length, 3);
  assert.deepEqual(result, await removals.handle(input));
  assert.equal(service.store.getSource(a.id), null);
  assert.equal(mirror.getSource(a.id), null);
  assert.deepEqual(service.store.versions(b.id), []);
  assert.ok(service.store.getSource(c.id));
  assert.throws(() => mirror.readSnapshot(a.snapshotId));
  await assert.rejects(
    client.request(
      '/v1/consumer/snapshot?' +
        new URLSearchParams({ manifestId: manifest.id, sourceId: a.id, snapshotId: a.snapshotId })
    )
  );
  const byId = id => store.snapshot.records.find(r => r.id === id);
  assert.equal(byId('sole').state, 'withdrawn');
  assert.equal(byId('partial').state, 'withdrawn');
  assert.equal(byId('keep').state, 'adopted');
  assert.deepEqual(
    byId('keep').evidence.map(e => e.sourceId),
    [c.id]
  );
  assert.match(byId(ontology.id).overview, /knowledge:keep/);
  assert.doesNotMatch(byId(ontology.id).overview, /knowledge:sole|直接引用|source=alpha/);
  assert.match(byId(ontology.id).overview, /## 后续\n\n其他事项。/);
  assert.equal(
    store.db.prepare("SELECT COUNT(*) n FROM contributions WHERE state='pending'").get().n,
    1
  );
  assert.equal(
    service.pipeline.get(task.id).items.find(i => i.sourceId === a.id).state,
    'cancelled'
  );
  assert.equal(service.pipeline.get(task.id).items.find(i => i.sourceId === c.id).state, 'queued');
  assert.throws(() => service.store.saveSource(a, { source: a, blocks: [] }), /删除/);
  assert.equal((await removals.handle({ action: 'history' })).items.length, 1);
  assert.ok((await removals.handle({ action: 'undo', id: input.id })).undoneAt);
  assert.equal(byId(ontology.id).overview, overview);
  assert.equal(byId('sole').state, 'adopted');
  assert.equal(service.store.versions(a.id).length, 2);
  assert.ok(mirror.readSnapshot(old.snapshotId));
  assert.equal(
    service.pipeline.get(task.id).items.find(i => i.sourceId === a.id).state,
    'cancelled'
  );
  assert.throws(() => service.pipeline.receiveResult(task.items[0], {}, task.id), /已删除/);
  assert.equal((await removals.handle({ action: 'history' })).items.length, 1);
});

test('changed scope requires a fresh preview; retries finish interrupted deletion and expiry keeps shared files', async t => {
  const { service, client, mirror, store, a, old, file, privateFile, removals } = await fixture(t);
  const sourceIds = [a.id],
    first = await removals.handle({ action: 'preview', sourceIds });
  service.pipeline.create({ sourceIds, requestId: 'new-work' });
  await assert.rejects(
    removals.handle({ action: 'delete', id: 'stale', sourceIds, stamp: first.stamp }),
    /变化/
  );
  assert.ok(service.store.getSource(a.id));
  const preview = await removals.handle({ action: 'preview', sourceIds });
  let fail = true;
  const flaky = {
    async request(path, input) {
      const r = await client.request(path, input);
      if (fail && path.endsWith('/apply')) {
        fail = false;
        throw Error('connection lost after commit');
      }
      return r;
    },
  };
  const interrupted = new SourceRemovalService(store, flaky),
    input = { action: 'delete', id: 'recover', sourceIds, stamp: preview.stamp };
  await assert.rejects(interrupted.handle(input), /connection lost/);
  const result = await removals.handle(input);
  assert.equal(result.id, 'recover');
  assert.equal(mirror.getSource(a.id), null);
  const manager = new MaterialRemovals(service.store, service.pipeline);
  manager.sweep(result.undoUntil + 1);
  assert.equal(existsSync(join(service.store.rawRoot, old.snapshotId + '.json')), false);
  assert.equal(existsSync(join(service.store.rawRoot, 'assets', privateFile)), false);
  assert.equal(existsSync(join(service.store.rawRoot, 'assets', file)), true);
  store.db.prepare('UPDATE source_deletions SET until=0 WHERE id=?').run(result.id);
  await assert.rejects(removals.handle({ action: 'undo', id: result.id }), /撤销期限/);
  store.db
    .prepare('UPDATE source_deletions SET at=? WHERE id=?')
    .run(Date.now() - historyMs - 1, result.id);
  assert.deepEqual((await removals.handle({ action: 'history' })).items, []);
});

test('a running collection cannot write back after deletion and undo, and empty sources can be removed', async t => {
  const { service, removals, a } = await fixture(t);
  let finish, entered;
  const started = new Promise(resolve => {
    entered = resolve;
  });
  service.pipeline.executors.local = async () => {
    entered();
    await new Promise(resolve => {
      finish = resolve;
    });
    return {
      identity: a.identity,
      normalized: { source: a, blocks: [{ id: 'late', text: '迟到的结果' }] },
    };
  };
  const task = service.pipeline.create({ sourceIds: [a.id], requestId: 'in-flight' }),
    run = service.pipeline.execute(task.id);
  await started;
  const empty = service.store.saveSource({
    id: 'empty',
    kind: 'meeting',
    identity: 'local:empty',
    title: '尚未获取的会议',
  });
  const sourceIds = [a.id, empty.id],
    preview = await removals.handle({ action: 'preview', sourceIds });
  try {
    assert.equal(preview.running, 1);
    await removals.handle({
      action: 'delete',
      id: 'during-fetch',
      sourceIds,
      stamp: preview.stamp,
    });
    assert.equal(service.store.getSource(empty.id), null);
    await removals.handle({ action: 'undo', id: 'during-fetch' });
  } finally {
    finish();
    await run;
  }
  assert.equal(service.store.getSource(a.id).snapshotId, a.snapshotId);
  assert.equal(service.store.versions(empty.id).length, 0);
  assert.equal(service.pipeline.get(task.id).phase, 'cancelled');
  assert.equal(service.pipeline.control({ id: task.id, action: 'resume' }).phase, 'cancelled');
});
