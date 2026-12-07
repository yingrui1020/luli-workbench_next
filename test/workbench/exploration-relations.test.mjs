import assert from 'node:assert/strict';
import test from 'node:test';
import {
  branchContents,
  indexExploration,
  matchingSegments,
} from '../../public/ontology/exploration-relations.mjs';

test('one assignment projects two real segments and merges parallel evidence without adding indirect links', () => {
  const assignment = { id: 'assignment', claimType: 'assignment' },
    extra = { id: 'owns', claimType: 'relation', relationType: 'owns' },
    next = { id: 'next', claimType: 'relation', relationType: 'related' };
  const index = indexExploration({
    nodes: ['person', 'role', 'team', 'campaign', 'alone'].map(id => ({ id })),
    edges: [
      { from: 'person', to: 'role', record: assignment },
      { from: 'role', to: 'team', record: assignment },
      { from: 'team', to: 'role', record: extra },
      { from: 'campaign', to: 'team', record: next },
    ],
  });
  const first = branchContents('person', new Set(['person']), [], index);
  assert.deepEqual([...first.ids].sort(), ['person', 'role', 'team']);
  assert.equal(first.edges.size, 2);
  assert.equal(first.facts.size, 1);
  const team = index.lines.find(line => line.to === 'team' && line.from === 'role');
  assert.equal(matchingSegments(team, first.facts, 'all').length, 1);
  const expanded = branchContents('person', new Set(['person', 'team']), ['alone'], index);
  assert.equal(expanded.ids.size, 5);
  assert.equal(expanded.edges.size, 3);
  assert.equal(matchingSegments(team, expanded.facts, 'all').length, 2);
  assert.deepEqual(
    matchingSegments(team, expanded.facts, 'owns').map(s => s.record.id),
    ['owns']
  );
  assert.equal(branchContents('person', new Set(), [], index).ids.size, 1);
});
