import { test } from 'node:test';
import assert from 'node:assert/strict';
import { searchCurrentView } from '../../public/core/search.mjs';

const data = {
  records: [
    {
      id: 'c',
      kind: 'concept',
      name: '大促货盘',
      aliases: ['CKP'],
      body: '招选与供给',
      category: '货盘',
    },
    { id: 'rule', kind: 'concept', name: '价格规则', body: '报名要求', category: '业务规则' },
    { id: 'r', kind: 'role', name: '大促负责人', body: '协调活动' },
    { id: 'p', kind: 'person', name: '陈明', aliases: ['Ming Chen'], body: '供给运营' },
    { id: 'p2', kind: 'person', name: '李华', body: '价格策略' },
    {
      id: 'a',
      kind: 'assignment',
      name: '陈明 · 大促负责人',
      roleId: 'r',
      personId: 'p',
      scope: '美国',
      timeLabel: '2026 H2',
      body: '负责活动节奏',
    },
  ],
  proposals: [
    {
      id: 'pending',
      state: 'pending',
      title: '补充大促规则',
      record: { body: '更新报名要求' },
      reason: '原文有新版本',
    },
    { id: 'done', state: 'accepted', title: '旧大促规则', record: { body: '已收录' } },
  ],
};
const ids = options => searchCurrentView(data, options).records.map(r => r.id);

test('the same query follows the active tab instead of mixing all object types', () => {
  assert.deepEqual(ids({ query: '大促', view: 'knowledge' }), ['c']);
  assert.deepEqual(ids({ query: '大促', view: 'people' }), ['r', 'p']);
  assert.deepEqual(ids({ query: '大促', view: 'knowledge', review: true }), ['pending']);
});
test('graph search only locates objects in the displayed type and neighborhood range', () => {
  assert.deepEqual(ids({ query: '大促', view: 'graph', graphNodes: [data.records[2]] }), ['r']);
  assert.deepEqual(ids({ query: '大促', view: 'graph', graphNodes: [] }), []);
});
test('knowledge search supports aliases and respects the active knowledge category', () => {
  assert.deepEqual(ids({ query: ' ckp ', view: 'knowledge' }), ['c']);
  assert.deepEqual(ids({ query: '大促', view: 'knowledge', category: '业务规则' }), []);
});
test('people can be found by alias, role, responsibility and assignment scope', () => {
  assert.deepEqual(ids({ query: 'ming chen', view: 'people' }), ['p']);
  assert.deepEqual(new Set(ids({ query: '美国', view: 'people' })), new Set(['r', 'p']));
  assert.deepEqual(new Set(ids({ query: '活动节奏', view: 'people' })), new Set(['r', 'p']));
});
test('review lookup includes pending reasons and excludes previously handled proposals', () => {
  assert.deepEqual(ids({ query: '新版本', review: true }), ['pending']);
  assert.deepEqual(ids({ query: '旧大促', review: true }), []);
});
test('scope is applied before limiting matches so other types cannot crowd out the current view', () => {
  const many = {
    records: [
      ...Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, kind: 'person', name: '共同名称' })),
      { id: 'last', kind: 'concept', name: '共同名称' },
    ],
    proposals: [],
  };
  assert.deepEqual(
    searchCurrentView(many, { query: '共同名称' }).records.map(r => r.id),
    ['last']
  );
  const people = searchCurrentView(many, { query: '共同名称', view: 'people' });
  assert.equal(people.total, 30);
  assert.equal(people.records.length, 20);
  assert.deepEqual(searchCurrentView(many, { query: '  ' }), { records: [], total: 0, query: '' });
});
