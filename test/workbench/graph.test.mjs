import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGraph, GRAPH_KINDS, reduceGraphView } from '../../public/ontology/graph.mjs';
const records = [
  { id: 'c', kind: 'concept' },
  { id: 'isolated', kind: 'concept' },
  { id: 'r', kind: 'role' },
  { id: 'p', kind: 'person' },
  { id: 'mentioned', kind: 'person' },
  { id: 'a', kind: 'assignment', roleId: 'r', personId: 'p', scope: '2026' },
  { id: 'e', kind: 'relation', fromId: 'r', toId: 'c' },
];
test('graph uses explicit semantic and assignment edges, not mentions', () => {
  const g = buildGraph(records, { people: true });
  assert.equal(g.edges.length, 2);
  assert.ok(!g.nodes.some(n => n.id === 'mentioned'));
  assert.ok(g.nodes.some(n => n.id === 'isolated'));
  assert.equal(buildGraph(records).edges.length, 1);
});
test('focused graph includes only selected hop range and preserves evidence record', () => {
  let g = buildGraph(records, { people: true, focus: 'c', depth: 1 });
  assert.deepEqual(
    g.nodes.map(n => n.id),
    ['c', 'r']
  );
  g = buildGraph(records, { people: true, focus: 'c', depth: 2 });
  assert.deepEqual(
    g.nodes.map(n => n.id),
    ['c', 'r', 'p']
  );
  assert.equal(g.edges.find(e => e.id === 'a').record.scope, '2026');
});
test('hiding roles keeps related people visible without inventing a person-to-concept shortcut', () => {
  const g = buildGraph(records, { kinds: ['concept', 'person'] });
  assert.deepEqual(
    g.nodes.map(n => n.id),
    ['c', 'isolated', 'p']
  );
  assert.equal(g.edges.length, 0);
  const local = buildGraph(records, { kinds: ['concept', 'person'], focus: 'c', depth: 2 });
  assert.deepEqual(
    local.nodes.map(n => n.id),
    ['c', 'p']
  );
  assert.equal(local.edges.length, 0);
  assert.equal(buildGraph(records, { kinds: [] }).nodes.length, 0);
});
test('returning from a person neighborhood clears focus and selection while retaining chosen types', () => {
  const view = { kinds: ['role', 'person'], emphasis: ['role', 'person'], depth: 2 };
  const selected = reduceGraphView(view, { type: 'select', id: 'p' });
  const local = reduceGraphView(selected, { type: 'focus', id: 'p' });
  assert.equal(buildGraph(records, local).nodes.length, 2);
  for (const action of [
    { type: 'overview' },
    { type: 'select', id: '' },
    { type: 'select', id: 'p' },
    { type: 'focus', id: 'p' },
  ]) {
    const next = reduceGraphView(local, action);
    assert.equal(next.focus, '');
    assert.equal(next.selected, '');
    assert.deepEqual(next.emphasis, view.emphasis);
    assert.deepEqual(next.kinds, view.kinds);
  }
});
test('multiple type highlights preserve the selection and graph, including in a local range', () => {
  const view = { kinds: GRAPH_KINDS, focus: 'r', selected: 'r', depth: 2 };
  const emphasis = reduceGraphView(view, { type: 'emphasize', kinds: ['person', 'role'] });
  assert.deepEqual(emphasis.emphasis, ['role', 'person']);
  assert.equal(emphasis.selected, 'r');
  assert.equal(emphasis.focus, 'r');
  assert.deepEqual(buildGraph(records, emphasis), buildGraph(records, view));
  const other = reduceGraphView(emphasis, { type: 'select', id: 'p' });
  assert.deepEqual(other.emphasis, emphasis.emphasis);
  assert.equal(other.selected, 'p');
  const cleared = reduceGraphView(other, { type: 'emphasize', kinds: [] });
  assert.deepEqual(cleared.emphasis, []);
  assert.equal(cleared.selected, 'p');
  assert.equal(cleared.focus, 'r');
});
test('hidden highlighted types keep their preference without leaving an invisible selected object', () => {
  const view = {
    kinds: GRAPH_KINDS,
    focus: 'r',
    selected: 'r',
    emphasis: ['role', 'person'],
    depth: 2,
  };
  const hidden = reduceGraphView(view, {
    type: 'kinds',
    kinds: ['concept', 'person'],
    hiddenIds: ['r'],
  });
  assert.equal(hidden.focus, '');
  assert.equal(hidden.selected, '');
  assert.deepEqual(hidden.emphasis, view.emphasis);
  const restored = reduceGraphView(hidden, { type: 'kinds', kinds: GRAPH_KINDS });
  assert.deepEqual(restored.emphasis, view.emphasis);
  assert.deepEqual(restored.kinds, GRAPH_KINDS);
});
test('existing single-type highlight links remain valid and new multi-type links ignore invalid types', () => {
  assert.deepEqual(reduceGraphView({ emphasis: 'person' }, { type: 'overview' }).emphasis, [
    'person',
  ]);
  assert.deepEqual(
    reduceGraphView({ emphasis: 'person,role,invalid' }, { type: 'overview' }).emphasis,
    ['role', 'person']
  );
});
