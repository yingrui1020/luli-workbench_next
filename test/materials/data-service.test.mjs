import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { sha } from '../../src/workbench/knowledge/store.mjs';
import { createBackup, restoreBackup } from '../../src/runtime/backup.mjs';

const temp = () => mkdtempSync(join(tmpdir(), 'luli-data-'));
function ontology(store, id) {
  store.mutate({
    action: 'upsert',
    operationId: 'ontology-' + id,
    expectedGeneration: store.publication().generation,
    record: { id, kind: 'ontology', name: id, body: '' },
  });
}
function capture(id, text = '原始内容') {
  return {
    source: { id, title: '共享文档' },
    blocks: [{ id: 'p1', text }],
    media: [],
    people: [],
    comments: [],
  };
}

test('one independent archive serves two ontologies; updates, citations and processing cursors stay scoped', () => {
  const data = new DataStore(temp()),
    store = new KnowledgeStore(temp(), { dataRoot: data.root, dataReadOnly: true });
  try {
    ontology(store, 'a');
    ontology(store, 'b');
    ontology(store, 'unlinked');
    const saved = data.saveSource(
      {
        id: 'shared',
        title: '共享文档',
        kind: 'document',
        url: 'https://example.larkoffice.com/docx/shared',
        capturedAt: '2026-11-01T00:00:00Z',
      },
      capture('shared')
    );
    store.linkSource('a', saved.id);
    store.linkSource('b', saved.id, { archiveOnly: true });
    assert.equal(data.sources().length, 1);
    assert.equal(data.getSource(saved.id).ontologyId, undefined);
    assert.equal(store.sources('a')[0].snapshotId, store.sources('b')[0].snapshotId);
    assert.equal(
      store.db
        .prepare("SELECT COUNT(*) n FROM agent_events WHERE ontology='a' AND type='source'")
        .get().n,
      1
    );
    assert.equal(
      store.db
        .prepare("SELECT COUNT(*) n FROM agent_events WHERE ontology='b' AND type='source'")
        .get().n,
      0
    );
    const evidence = [
      { sourceId: saved.id, snapshotId: saved.snapshotId, blockId: 'p1', quote: '原始内容' },
    ];
    for (const id of ['a', 'b'])
      store.mutate({
        action: 'upsert',
        operationId: 'concept-' + id,
        expectedGeneration: store.publication().generation,
        record: {
          id: 'concept-' + id,
          kind: 'concept',
          ontologyId: id,
          name: '对象',
          fields: {},
          evidence,
        },
      });
    assert.throws(
      () =>
        store.mutate({
          action: 'upsert',
          operationId: 'bad',
          expectedGeneration: store.publication().generation,
          record: {
            id: 'bad',
            kind: 'concept',
            ontologyId: 'unlinked',
            name: '越界引用',
            fields: {},
            evidence,
          },
        }),
      /当前本体/
    );
    const repo = new AgentRepository(store),
      run = repo.createRun({ ontologyId: 'a', sourceIds: [saved.id], refresh: false });
    repo.markSource(run.id, { ...saved, contentHash: 'first' });
    assert.equal(repo.sourceState('b', saved.id), undefined);
    const latest = data.saveSource(
      { ...saved, capturedAt: '2026-11-02T00:00:00Z' },
      capture('shared', '新内容')
    );
    store.observeSources();
    store.observeSources();
    assert.equal(
      store.db
        .prepare("SELECT COUNT(*) n FROM agent_events WHERE ontology='a' AND type='source'")
        .get().n,
      2
    );
    assert.equal(store.sources('b')[0].snapshotId, latest.snapshotId);
    assert.equal(data.versions(saved.id).length, 2);
    assert.equal(store.readSnapshot(saved.snapshotId).blocks[0].text, '原始内容');
    store.checkSource(saved.id, { ontologyId: 'a' });
    assert.equal(store.contributions('b').length, 0);
    assert.equal(store.contributions('a').length, 1);
    assert.throws(() => repo.ensureScope('unlinked', [saved.id]), /范围/);
  } finally {
    store.close();
    data.close();
  }
});

test('registering a document for a second ontology reuses its resource identity and archive', () => {
  const store = new KnowledgeStore(temp()),
    sources = new SourceService(store, {});
  try {
    ontology(store, 'a');
    ontology(store, 'b');
    const one = sources.register({
        ontologyId: 'a',
        url: 'https://example.larkoffice.com/docx/shared?from=a',
      }),
      two = sources.register({
        ontologyId: 'b',
        url: 'https://example.larkoffice.com/docx/shared#p1',
      });
    assert.equal(one.id, two.id);
    assert.equal(store.data.sources().length, 1);
    assert.ok(store.hasSource('a', two.id) && store.hasSource('b', one.id));
  } finally {
    store.close();
  }
});

test('unchanged captures reuse a version across collection clocks and aliases', () => {
  const data = new DataStore(temp());
  try {
    const first = data.saveSource(
      { id: 'one', url: 'https://example.larkoffice.com/docx/shared' },
      capture('one')
    );
    const next = capture('two');
    next.source.capturedAt = '2026-11-06T12:00:00Z';
    next.source.collection = { collectorId: 'another' };
    const second = data.saveSource(
      { id: 'two', url: 'https://example.larkoffice.com/docx/shared' },
      next
    );
    assert.equal(second.id, first.id);
    assert.equal(second.snapshotId, first.snapshotId);
    assert.equal(data.versions('two').length, 1);
  } finally {
    data.close();
  }
});

test('legacy migration retains original bytes and aliases while consolidating duplicate source identities', () => {
  const legacy = temp();
  mkdirSync(join(legacy, 'runtime'));
  mkdirSync(join(legacy, 'raw'));
  const db = new DatabaseSync(join(legacy, 'runtime', 'runtime.sqlite'));
  db.exec(
    'CREATE TABLE sources(id TEXT PRIMARY KEY,ontology TEXT,payload TEXT);CREATE TABLE jobs(id TEXT,source_id TEXT,ontology TEXT,state TEXT,message TEXT,created_at TEXT,updated_at TEXT);'
  );
  const hashes = [];
  for (const [i, id] of ['old-a', 'old-b'].entries()) {
    const raw = JSON.stringify(capture(id, '历史原文 ' + id)),
      hash = sha(raw);
    hashes.push(hash);
    writeFileSync(join(legacy, 'raw', hash + '.json'), raw);
    db.prepare('INSERT INTO sources VALUES(?,?,?)').run(
      id,
      id,
      JSON.stringify({
        id,
        ontologyId: id,
        url: 'https://example.larkoffice.com/docx/shared',
        snapshotId: hash,
        capturedAt: `2026-11-0${i + 1}T00:00:00Z`,
      })
    );
  }
  db.close();
  const data = new DataStore(temp());
  try {
    data.importLegacy(legacy);
    data.importLegacy(legacy);
    assert.equal(data.sources().length, 1);
    assert.equal(data.getSource('old-a').id, data.getSource('old-b').id);
    assert.equal(data.versions('old-b').length, 2);
    assert.equal(data.getSource('old-a').snapshotId, hashes[1]);
    for (const hash of hashes) {
      assert.equal(sha(readFileSync(join(data.rawRoot, hash + '.json'))), hash);
      assert.ok(existsSync(join(legacy, 'raw', hash + '.json')));
    }
  } finally {
    data.close();
  }
});

test('standalone service archives without an ontology, rejects browser and unauthenticated writes, and supports an ontology client', async () => {
  const service = await startDataService({ root: temp(), codeRoot: process.cwd() }),
    url = `http://127.0.0.1:${service.port}`,
    client = new DataClient({ url, root: service.store.root });
  const store = new KnowledgeStore(temp(), { dataRoot: service.store.root, dataReadOnly: true });
  try {
    assert.equal(existsSync(join(service.store.root, 'knowledge')), false);
    assert.equal((await fetch(url + '/health')).status, 200);
    assert.equal((await fetch(url + '/v1/sources', { method: 'POST', body: '{}' })).status, 403);
    assert.equal(
      (await fetch(url + '/health', { headers: { Origin: 'https://example.com' } })).status,
      403
    );
    const saved = await client.request('/v1/sources', {
      kind: 'chat',
      title: '资料',
      text: '独立保存的原始消息',
    });
    assert.equal(saved.ontologyId, undefined);
    assert.equal((await client.request('/v1/sources')).total, 1);
    ontology(store, 'a');
    const adapter = new OntologySources(store, client),
      linked = await adapter.register({
        kind: 'document',
        title: '文档',
        url: 'https://example.larkoffice.com/docx/shared',
        ontologyId: 'a',
      });
    assert.ok(store.hasSource('a', linked.id));
    assert.throws(() => store.saveSource(linked), /独立数据服务/);
    const own = await client.request('/v1/snapshot?source=' + saved.id + '&id=' + saved.snapshotId);
    assert.match(own.blocks[0].text, /原始消息/);
    await assert.rejects(
      client.request('/v1/snapshot?source=' + linked.id + '&id=' + saved.snapshotId),
      /不匹配/
    );
  } finally {
    store.close();
    await service.close();
  }
});

test('backup of a separate archive restores historical references without the original service', async () => {
  const data = new DataStore(temp()),
    store = new KnowledgeStore(temp(), { dataRoot: data.root, dataReadOnly: true });
  try {
    ontology(store, 'a');
    const source = data.saveSource({ id: 'shared' }, capture('shared'));
    store.linkSource('a', source.id, { archiveOnly: true });
    const saved = await createBackup(store),
      target = join(temp(), 'restored');
    restoreBackup(join(store.root, 'backups', saved.id), target);
    const restored = new KnowledgeStore(target);
    try {
      assert.equal(restored.sources('a')[0].snapshotId, source.snapshotId);
      assert.equal(restored.readSnapshot(source.snapshotId).blocks[0].text, '原始内容');
    } finally {
      restored.close();
    }
  } finally {
    store.close();
    data.close();
  }
});

test('immutable original cache evicts by size and recent use; fresh reads still verify the exact bytes', () => {
  const store = new DataStore(temp());
  try {
    const raw = JSON.stringify({ blocks: [{ id: 'a', text: '原句' }] });
    const id = sha(raw),
      path = join(store.rawRoot, id + '.json');
    writeFileSync(path, raw);
    const actual = store.readSnapshot(id);
    assert.equal(store.readSnapshot(id), actual);
    // Supply known serialized sizes to exercise the byte limit without allocating large objects.
    const part = 32 * 1024 * 1024;
    store.cache.set('older', {}, part);
    store.cache.set('recent', {}, part);
    assert.equal(store.readSnapshot(id), actual);
    store.cache.set('newest', {}, part);
    assert.equal(store.cache.has('older'), false);
    assert.equal(store.cache.has('recent'), true);
    assert.equal(store.readSnapshot(id), actual);
    store.cache.set('single-oversize', {}, part + 1);
    assert.equal(store.cache.has('single-oversize'), false);
    assert.equal(store.cache.delete('recent'), true);
    store.cache.set('replacement', {}, part);
    assert.equal(store.cache.has('newest'), true);
    store.cache.clear();
    for (let i = 0; i < 260; i++) store.cache.set('small-' + i, {}, 2);
    assert.equal(store.cache.size, 256);
    assert.equal(store.cache.has('small-0'), false);
    assert.deepEqual(store.readSnapshot(id), actual);
    writeFileSync(path, JSON.stringify({ blocks: [] }));
    assert.throws(() => store.readSnapshot(id, { fresh: true }), /校验失败/);
    assert.equal(store.cache.has(id), false);
  } finally {
    store.close();
  }
});
