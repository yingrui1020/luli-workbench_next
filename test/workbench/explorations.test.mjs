import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { ExplorationStore } from '../../src/workbench/exploration/exploration-store.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'luli-exploration-'));
  let store = new KnowledgeStore(root);
  t.after(() => store.close());
  const command = input =>
    store.mutate({
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      ...input,
    });
  command({
    action: 'batch',
    records: [
      { id: 'ops', kind: 'ontology', name: '测试本体', body: '' },
      { id: 'other', kind: 'ontology', name: '另一业务', body: '' },
    ],
  });
  command({
    action: 'batch',
    records: [
      { id: 'topic', kind: 'concept', ontologyId: 'ops', name: '主题', fields: {} },
      { id: 'unit', kind: 'orgUnit', ontologyId: 'ops', name: '组织', fields: {} },
      { id: 'foreign', kind: 'concept', ontologyId: 'other', name: '其他本体对象', fields: {} },
    ],
  });
  const config = {
    mode: 'local',
    ids: ['topic', 'unit'],
    seeds: ['topic'],
    claimIds: [],
    positions: { topic: { x: 20, y: 30 } },
    pinned: ['topic'],
    selected: ['topic'],
    kinds: ['concept', 'orgUnit'],
    viewport: { zoom: 1.2, pan: { x: 4, y: 5 } },
  };
  return {
    get store() {
      return store;
    },
    views: new ExplorationStore(store),
    config,
    command,
    reopen() {
      store.close();
      store = new KnowledgeStore(root);
      return new ExplorationStore(store);
    },
  };
}
test('multiple saved explorations survive a store restart without changing facts or publication', t => {
  const s = setup(t),
    before = structuredClone(s.store.snapshot.records),
    generation = s.store.publication().generation;
  const one = s.views.save('ops', { name: '职责关系', config: s.config });
  const two = s.views.save('ops', { name: '全局结构', config: { ...s.config, mode: 'all' } });
  assert.notEqual(one.id, two.id);
  assert.equal(s.views.list('ops').length, 2);
  const restored = s.reopen();
  assert.deepEqual(restored.get('ops', one.id).config.viewport, { zoom: 1.2, pan: { x: 4, y: 5 } });
  assert.deepEqual(s.store.snapshot.records, before);
  assert.equal(s.store.publication().generation, generation);
  restored.remove('ops', { id: one.id, expectedRevision: 1 });
  assert.equal(restored.list('ops').length, 1);
  assert.deepEqual(s.store.snapshot.records, before);
});
test('name uniqueness, optimistic revisions, ownership and ontology boundaries protect saved views', t => {
  const s = setup(t),
    v = s.views.save('ops', { name: '探索 A', config: s.config });
  assert.throws(() => s.views.save('ops', { name: ' 探索 A ', config: s.config }), /同名/);
  const changed = s.views.save('ops', {
    id: v.id,
    name: '探索 B',
    expectedRevision: 1,
    config: s.config,
  });
  assert.equal(changed.revision, 2);
  assert.throws(
    () => s.views.save('ops', { id: v.id, name: '覆盖', expectedRevision: 1, config: s.config }),
    /已被更新/
  );
  assert.throws(() => s.views.remove('ops', { id: v.id, expectedRevision: 1 }), /已被更新/);
  assert.throws(() => s.views.get('other', v.id), /不存在/);
  assert.throws(
    () => new ExplorationStore(s.store, { owner: 'different' }).get('ops', v.id),
    /不存在/
  );
  assert.throws(
    () =>
      s.views.save('ops', {
        name: '跨本体',
        config: {
          ...s.config,
          ids: ['foreign'],
          seeds: [],
          pinned: [],
          selected: [],
          positions: {},
        },
      }),
    /当前本体/
  );
  assert.throws(
    () =>
      s.views.save('ops', {
        name: '异常位置',
        config: { ...s.config, positions: { topic: { x: Infinity, y: 0 } } },
      }),
    /位置无效/
  );
  assert.equal(s.views.get('ops', v.id).name, '探索 B');
});
test('reopening an exploration reports unavailable relationship evidence without reviving it', t => {
  const s = setup(t);
  s.command({
    action: 'upsert',
    record: {
      id: 'relationship',
      kind: 'claim',
      claimType: 'relation',
      ontologyId: 'ops',
      name: '关联',
      text: '主题与组织关联',
      fromId: 'topic',
      toId: 'unit',
      relationType: 'related',
    },
  });
  const saved = s.views.save('ops', {
    name: '关系依据',
    config: { ...s.config, claimIds: ['relationship'] },
  });
  s.command({
    action: 'upsert',
    record: { id: 'relationship', state: 'withdrawn', withdrawalReason: '依据失效' },
  });
  const loaded = s.views.get('ops', saved.id);
  assert.deepEqual(loaded.unavailableClaimIds, ['relationship']);
  assert.equal(loaded.changed, true);
  assert.equal(s.store.snapshot.records.find(r => r.id === 'relationship').state, 'withdrawn');
});

test('a saved project overlay restores display preferences separately from ontology objects and knowledge', t => {
  const s = setup(t),
    generation = s.store.publication().generation;
  const prefs = {
    scope: 'topic',
    edition: 'cited',
    knowledge: 'citation',
    visible: true,
    open: ['design@2'],
    focus: 'directory-person:shared-id',
    memberTeam: 'design@2',
    pinned: ['design@2'],
    positions: { 'design@2': { x: 12, y: 34 } },
  };
  const save = teamOverlay =>
    s.views.save('ops', { name: '项目图', config: { ...s.config, teamOverlay } });
  const saved = save({ ...prefs, people: [{ name: '不属于视图配置' }] });
  const restored = s.reopen().get('ops', saved.id);
  assert.deepEqual(restored.config.teamOverlay, prefs);
  assert.deepEqual(restored.config.ids, s.config.ids);
  assert.deepEqual(restored.unavailableClaimIds, []);
  assert.equal(s.store.publication().generation, generation);
  assert.throws(
    () => s.views.normalize('ops', { ...s.config, teamOverlay: { ...prefs, scope: 'foreign' } }),
    /范围/
  );
  assert.throws(
    () => s.views.normalize('ops', { ...s.config, teamOverlay: { ...prefs, open: ['not an id'] } }),
    /标识/
  );
});

test('branch exploration saves collapsed branches, hidden types and pinned coordinates across restarts', t => {
  const s = setup(t);
  const branchState = { expanded: ['topic'], added: [], hidden: ['unit'] };
  const value = s.views.save('ops', { name: '从主题展开', config: { ...s.config, branchState } });
  const restored = s.reopen();
  assert.deepEqual(restored.get('ops', value.id).config.branchState, branchState);
  assert.throws(
    () =>
      restored.save('ops', {
        name: '外部对象',
        config: { ...s.config, branchState: { ...branchState, expanded: ['foreign'] } },
      }),
    /不属于当前探索/
  );
  assert.throws(
    () =>
      restored.save('ops', {
        name: '移出起点',
        config: { ...s.config, branchState: { ...branchState, hidden: ['topic'] } },
      }),
    /不属于当前探索/
  );
});
