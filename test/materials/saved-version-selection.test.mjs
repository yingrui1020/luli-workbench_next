import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDataService } from '../../src/materials/store/data-service.mjs';
import { DataClient } from '../../src/clients/data-client.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { OntologyExtraction } from '../../src/workbench/knowledge/ontology-extraction.mjs';

test('saved selection reads one page or the named versions, preserving history, scope and search', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-version-selection-'));
  const service = await startDataService({ root: join(root, 'materials'), automatic: false });
  t.after(() => service.close());
  const client = new DataClient({
    url: 'http://127.0.0.1:' + service.port,
    root: service.store.root,
  });
  const directory = join(root, 'workbench'),
    mirror = new MaterialMirror(directory, client);
  const store = new KnowledgeStore(directory, { dataAccessor: mirror });
  t.after(() => store.close());
  store.mutate({
    action: 'upsert',
    operationId: 'guide',
    expectedGeneration: store.publication().generation,
    record: { id: 'ops', kind: 'ontology', name: '纸灯展验收', constructionMode: 'manual' },
  });
  const repo = new AgentRepository(store),
    extraction = new OntologyExtraction(store, new OntologySources(store, client), {
      repo,
      pump() {},
    });
  const saved = [];
  for (let i = 0; i < 41; i++) {
    const id = 'lantern-' + i;
    for (let v = 1; v <= 5; v++) {
      const title = '展板 ' + i + ' V' + v,
        capturedAt = '2026-10-0' + v + 'T09:00:00Z';
      const source = { id, kind: 'document', title, capturedAt };
      const value = service.store.saveSource(source, {
        source,
        blocks: [{ id: 'line', text: '只能在正文中找到 ' + v }],
        derived: { summary: 'Day ' + i + ' 第 ' + v + ' 版' },
      });
      saved.push(id + '~' + value.snapshotId);
    }
    service.registry.setSource(
      { id, version: 0, role: i ? 'current' : 'pending' },
      { actor: 'human' }
    );
  }
  const baseline = [];
  let offset = 0;
  do {
    const page = service.catalog.list({
      usage: 'all',
      records: 'all',
      lite: true,
      offset,
      limit: 100,
    });
    baseline.push(...page.items);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(baseline.length, 205);
  const pairs = JSON.stringify([saved[0].split('~')]);
  const plan = service.store.db
    .prepare('EXPLAIN QUERY PLAN ' + service.selection.batch.sourceSQL)
    .all({ pairs, scope: null, kind: 'all' });
  assert.ok(plan.some(row => /SEARCH v .*source_id=\? AND snapshot_id=\?/.test(row.detail)));
  const countsTime = [];
  for (let i = 0; i < 51; i++) {
    const before = performance.now();
    service.selection.counts.all({ scope: null });
    countsTime.push(performance.now() - before);
  }
  t.diagnostic(
    '41 份虚构文档、205 个保存版本，库内分类计数中位耗时 ' +
      countsTime.sort((a, b) => a - b)[25].toFixed(3) +
      ' ms'
  );
  const details = t.mock.method(service.catalog, 'selectionItem'),
    links = t.mock.method(store.materialRelations, 'linked');
  const calls = [],
    request = client.request.bind(client);
  t.mock.method(client, 'request', async (path, input) => {
    const response = await request(path, input);
    calls.push({ path, returned: response.items?.length });
    return response;
  });
  const read = (options = {}) =>
    extraction.catalog({ ontologyId: 'ops', records: true, ...options });
  async function budget(options, n) {
    calls.length = 0;
    details.mock.resetCalls();
    links.mock.resetCalls();
    const page = await read(options);
    assert.deepEqual(calls, [{ path: '/v1/library/selection', returned: n }]);
    assert.equal(details.mock.callCount(), n);
    assert.equal(links.mock.callCount(), n);
    return page;
  }
  const first = await budget({ limit: 20 }, 20);
  assert.deepEqual(first.counts, { document: 205, chat: 0, meeting: 0, manual: 0 });
  assert.equal(first.nextOffset, 20);
  const all = [...first.items];
  offset = first.nextOffset;
  while (offset !== null) {
    const page = await read({ offset, limit: 20 });
    all.push(...page.items);
    offset = page.nextOffset;
  }
  assert.deepEqual(
    all.map(row => row.id),
    baseline.map(row => row.recordId)
  );
  const keys = [saved[0], saved[92], saved[204]];
  const exact = await budget(
    { ids: [...keys, keys[0], 'lantern-3~' + saved[0].split('~')[1]], limit: 100 },
    3
  );
  assert.deepEqual(
    exact.items,
    all.filter(row => keys.includes(row.id))
  );
  assert.equal(exact.items.find(row => row.sourceId === 'lantern-0').eligible, false);
  assert.deepEqual(exact.counts, first.counts);
  assert.equal((await budget({ ids: [] }, 0)).total, 0);
  for (const q of ['v3 day 10', '只能在正文中找到', '第  2 版', 'DAY 2', 'Day %']) {
    const expected = baseline.filter(m =>
      (m.title + ' ' + m.summary).toLowerCase().includes(q.toLowerCase())
    );
    const page = await read({ q, offset: 1, limit: 7 });
    assert.deepEqual(
      page.items.map(row => row.id),
      expected.slice(1, 8).map(m => m.recordId)
    );
    assert.equal(page.total, expected.length);
    assert.deepEqual(page.counts, first.counts);
  }
  const empty = await read({ kind: 'meeting' });
  assert.equal(empty.total, 0);
  assert.deepEqual(empty.counts, first.counts);
  service.registry.activateScope({ id: 'lantern-scope', sourceIds: ['lantern-0', 'lantern-40'] });
  const scoped = await budget({ ids: keys }, 2);
  assert.deepEqual(scoped.counts, { document: 10, chat: 0, meeting: 0, manual: 0 });
  assert.deepEqual(
    scoped.items.map(row => row.id),
    all.filter(row => [keys[0], keys[2]].includes(row.id)).map(row => row.id)
  );
});
