import test from 'node:test';
import assert from 'node:assert/strict';
import {
  placeFan,
  placeProjectTeams,
  clearSightLines,
} from '../../public/ontology/relation-fan.mjs';
import { routeRelations, fractionInside } from '../../public/ontology/relation-paths.mjs';

function scenario(count, angle) {
  const items = new Map([
    ['root', { w: 228, h: 46, name: '起点' }],
    ['hub', { w: 186, h: 34, name: '活动' }],
  ]);
  const positions = new Map([
    ['root', { x: 320 * Math.cos(angle), y: 320 * Math.sin(angle) }],
    ['hub', { x: 0, y: 0 }],
  ]);
  const edges = [{ id: 'entry', from: 'root', to: 'hub' }],
    leaves = [];
  for (let i = 0; i < count; i++) {
    const id = String(i),
      kind = ['person', 'topic', 'role', 'org'][i % 4];
    items.set(id, {
      name: '对象 ' + i,
      w: 64 + ((73 * i) % 229),
      h: kind === 'person' ? 30 : 34,
      kind,
    });
    leaves.push(id);
    edges.push({ id: 'spoke' + i, from: i % 2 ? id : 'hub', to: i % 2 ? 'hub' : id });
  }
  const previous = new Map(positions);
  placeFan('hub', leaves, positions, items, edges, { parent: 'root' });
  for (const [id, p] of previous) assert.deepEqual(positions.get(id), p);
  const paths = new Map();
  routeRelations(items, positions, new Set(items.keys()), edges, paths);
  assert.equal(paths.size, count + 1);
  const bounds = new Map(
    [...items].map(([id, { w, h }]) => {
      const { x, y } = positions.get(id);
      return [id, { l: x - w / 2, r: x + w / 2, t: y - h / 2, b: y + h / 2 }];
    })
  );
  for (const [id, a] of bounds)
    for (const [other, b] of bounds)
      if (id < other)
        assert.ok(a.l >= b.r || b.l >= a.r || a.t >= b.b || b.t >= a.b, 'node overlap');
  for (const { id, from, to } of edges) {
    const path = paths.get(id);
    assert.equal(path.length, 2, 'an unobstructed star needs only straight spokes');
    for (const [other, b] of bounds)
      if (other !== from && other !== to) assert.equal(fractionInside(path[0], path[1], b), 0);
  }
  // Straight rays clipped from the same centre have no crossing outside the hub.
  const center = positions.get('hub');
  for (const { id } of edges) {
    const [a, b] = paths.get(id);
    assert.ok(
      Math.abs((a.x - center.x) * (b.y - center.y) - (a.y - center.y) * (b.x - center.x)) < 1e-6
    );
  }
}
test('mixed-width radial branches retain the entry and separate every spoke from any entry direction', () => {
  for (const theta of [0, 0.8, 1.6, 2.5, 3.2, 4.3, 5.4]) scenario(27, theta);
});
test('a large branch has a finite placement for every node and edge', () => scenario(128, Math.PI));

test('teams share the existing radial scene without shifting the business spokes or shrinking their viewport', () => {
  const items = new Map([['root', { w: 216, h: 46, name: '项目' }]]),
    positions = new Map([['root', { x: 0, y: 0 }]]),
    edges = [],
    leaves = [];
  for (let i = 0; i < 27; i++) {
    const id = 'business-' + i;
    items.set(id, { w: 80 + (i % 5) * 36, h: 34, name: id });
    leaves.push(id);
    edges.push({ id, from: 'root', to: id });
  }
  placeFan('root', leaves, positions, items, edges);
  const original = new Map(positions),
    extent = axis =>
      Math.max(
        ...[...positions].map(
          ([id, p]) => Math.abs(p[axis]) + items.get(id)[axis === 'x' ? 'w' : 'h'] / 2
        )
      );
  const w = extent('x'),
    h = extent('y'),
    teams = ['design', 'supply', 'growth', 'other'];
  for (const id of teams) {
    items.set(id, { w: 148, h: 34, name: id });
    edges.push({ id, from: 'root', to: id });
  }
  placeProjectTeams('root', teams, positions, items, edges);
  for (const [id, p] of original) assert.deepEqual(positions.get(id), p);
  assert.equal(positions.size, 32);
  assert.ok(extent('x') <= w * 1.1 && extent('y') <= h * 1.1);
  for (const id of teams)
    for (const [other, p] of positions) {
      if (id === other) continue;
      assert.ok(
        Math.abs(positions.get(id).x - p.x) >= (148 + items.get(other).w) / 2 ||
          Math.abs(positions.get(id).y - p.y) >= 34
      );
    }
});

test('a new link clears an older spoke with a local move and leaves pinned cards in place', () => {
  const positions = new Map(
    Object.entries({
      a: { x: -230, y: 0 },
      b: { x: 230, y: 0 },
      shared: { x: 40, y: -80 },
      leaf: { x: 0, y: -80 },
    })
  );
  const initial = new Map(positions);
  const items = new Map([...positions].map(([id]) => [id, { w: 64, h: 30, name: id }]));
  const pairs = [
    ['a', 'b'],
    ['a', 'leaf'],
    ['a', 'shared'],
    ['b', 'shared'],
  ];
  const edges = pairs.map(([from, to]) => ({ id: from + to, from, to }));
  clearSightLines(positions, items, edges, new Set(['a', 'b', 'leaf']), initial);
  for (const id of ['a', 'b', 'leaf']) assert.deepEqual(positions.get(id), initial.get(id));
  assert.notDeepEqual(positions.get('shared'), initial.get('shared'));
  const paths = new Map();
  routeRelations(items, positions, new Set(items.keys()), edges, paths);
  for (const [id, path] of paths)
    assert.equal(path.length, 2, id + ' has an unobstructed straight line');
});
