import test from 'node:test';
import assert from 'node:assert/strict';
import { buildKnowledgeGraph } from '../../public/ontology/knowledge-graph.mjs';
const types = ['concept', 'role', 'person', 'orgUnit'].map(typeKey => ({
  id: `type-${typeKey}`,
  kind: 'type',
  typeKey,
}));
const records = [
  ...types,
  { id: 'common-topic', kind: 'concept', name: '周报' },
  { id: 'common-role', kind: 'role', name: '值班角色' },
  { id: 'project-topic', kind: 'concept', name: '活动流程' },
  { id: 'project-role', kind: 'role', name: '活动统筹' },
  { id: 'person', kind: 'person', name: '甲' },
  { id: 'unit', kind: 'orgUnit', name: '横向团队' },
  { id: 'roster-only', kind: 'person', name: '只有出现记录的人' },
  { id: 'pending-only', kind: 'role', name: '待确认角色' },
];
const relation = (id, fromId, toId, projectId = null, usable = true) => ({
  id,
  name: id,
  claimType: 'relation',
  fromId,
  toId,
  projectId,
  usable,
});
const claims = [
  relation('common', 'common-role', 'common-topic'),
  relation('project', 'project-role', 'project-topic', 'event'),
  relation('pending', 'pending-only', 'roster-only', 'event', false),
];
test('default graph includes usable common and project relations and hides unrelated roster entries', () => {
  const graph = buildKnowledgeGraph(records, claims);
  assert.deepEqual(
    graph.edges.map(edge => edge.id),
    ['common', 'project']
  );
  assert.deepEqual(
    new Set(graph.nodes.map(node => node.id)),
    new Set(['common-topic', 'common-role', 'project-topic', 'project-role'])
  );
  assert.equal(graph.relationshipCount, 2);
  assert.equal(graph.hiddenUnconnectedCount, 4);
  assert.ok(!graph.nodes.some(node => node.id === 'pending-only'));
});
test('common and project scopes are explicit and unconnected display never invents edges', () => {
  const common = buildKnowledgeGraph(records, claims, { projectId: null });
  assert.deepEqual(
    common.edges.map(edge => edge.id),
    ['common']
  );
  assert.equal(common.nodes.length, 2);
  const project = buildKnowledgeGraph(records, claims, { projectId: 'event' });
  assert.deepEqual(
    project.edges.map(edge => edge.id),
    ['project']
  );
  const allObjects = buildKnowledgeGraph(records, claims, {
    projectId: 'event',
    showIsolated: true,
  });
  assert.equal(allObjects.nodes.length, 8);
  assert.equal(allObjects.edges.length, 1);
  assert.equal(allObjects.hiddenUnconnectedCount, 0);
  const empty = buildKnowledgeGraph(records, claims, { projectId: 'missing' });
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);
  assert.equal(empty.hiddenUnconnectedCount, 8);
});
test('type switches preserve enabled neighbours without fabricating replacement links', () => {
  const graph = buildKnowledgeGraph(records, claims, { kinds: ['role'] });
  assert.deepEqual(
    new Set(graph.nodes.map(node => node.id)),
    new Set(['common-role', 'project-role'])
  );
  assert.deepEqual(graph.edges, []);
  assert.equal(graph.hiddenUnconnectedCount, 1);
});
test('one usable assignment counts once while connecting person, role and organization; pending assignments stay out', () => {
  const assignment = {
    id: 'assignment',
    name: '项目任职',
    claimType: 'assignment',
    personId: 'person',
    roleId: 'project-role',
    orgUnitId: 'unit',
    projectId: 'event',
    usable: true,
  };
  const graph = buildKnowledgeGraph(records, [
    assignment,
    { ...assignment, id: 'pending-assignment', personId: 'roster-only', usable: false },
  ]);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.relationshipCount, 1);
  assert.equal(graph.nodes.length, 3);
  assert.ok(!graph.nodes.some(node => node.id === 'roster-only'));
});
test('focus follows only the selected scope and retains an isolated focus as an explicit empty neighbourhood', () => {
  const graph = buildKnowledgeGraph(records, claims, { focus: 'project-role' });
  assert.equal(graph.nodes.length, 2);
  assert.deepEqual(
    graph.edges.map(edge => edge.id),
    ['project']
  );
  const common = buildKnowledgeGraph(records, claims, { focus: 'project-role', projectId: null });
  assert.deepEqual(
    common.nodes.map(node => node.id),
    ['project-role']
  );
  assert.deepEqual(common.edges, []);
});
