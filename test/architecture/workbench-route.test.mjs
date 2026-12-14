import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveWorkbenchRoute,
  canonicalWorkbenchHash,
  routeHash,
} from '../../public/core/workbench-route.mjs';

test('the shared router distinguishes identically named sections', () => {
  for (const [module, view, owner] of [
    ['ontology', 'library', 'ontology'],
    ['materials', 'library', 'materials'],
    ['people', 'review', 'people'],
    ['materials', 'sources', 'materials'],
    ['agents', 'agents', 'agents'],
  ]) {
    const route = resolveWorkbenchRoute(routeHash({ module, view }));
    assert.deepEqual(
      [route.module, route.view, route.owner],
      [module, module === 'materials' && view === 'sources' ? 'library' : view, owner]
    );
  }
  const redirected = resolveWorkbenchRoute(
    routeHash({ module: 'ontology', view: 'review', ontology: 'ops' })
  );
  assert.deepEqual(
    [redirected.module, redirected.view, redirected.owner, redirected.agentTab, redirected.status],
    ['agents', 'agents', 'agents', 'runs', 'decision']
  );
  assert.equal(redirected.ontology, 'ops');
  const bookmark = resolveWorkbenchRoute(
    '#module=ontology&view=review&ontology=ops&id=proposal-example'
  );
  assert.equal(bookmark.owner, 'ontology');
  assert.equal(bookmark.view, 'review');
  assert.equal(bookmark.id, 'proposal-example');
  assert.deepEqual(resolveWorkbenchRoute(canonicalWorkbenchHash(bookmark)), bookmark);
});
test('legacy material links keep their module and evidence location', () => {
  const legacy =
    '#view=material&id=source-1&snapshotId=version-1&blockId=paragraph-2&section=body&usage=all&returnKey=return-1';
  const route = resolveWorkbenchRoute(legacy, { legacyCatalog: true });
  assert.equal(route.module, 'materials');
  assert.equal(route.navSection, 'library');
  const params = new URLSearchParams(canonicalWorkbenchHash(route).slice(1));
  for (const [key, value] of new URLSearchParams(legacy.slice(1)))
    assert.equal(params.get(key), value);
  assert.equal(params.has('owner'), false);
  assert.equal(params.has('section'), true);
});
test('legacy people review is distinct from ontology review', () => {
  assert.equal(resolveWorkbenchRoute('#view=review', { legacyCatalog: true }).module, 'people');
  const legacyOntologyReview = resolveWorkbenchRoute('#view=review');
  assert.equal(legacyOntologyReview.module, 'agents');
  assert.equal(legacyOntologyReview.view, 'agents');
  assert.equal(legacyOntologyReview.agentTab, 'runs');
  assert.equal(legacyOntologyReview.status, 'decision');
  assert.equal(resolveWorkbenchRoute('#view=library', { legacyCatalog: true }).module, 'materials');
  assert.equal(resolveWorkbenchRoute('#view=library').module, 'ontology');
});
test('detail routes highlight their parent section without losing the return route', () => {
  const back = 'module=materials&view=library&kind=meeting&q=黑五&usage=pending';
  const route = resolveWorkbenchRoute(
    routeHash({ module: 'people', view: 'person', id: 'person-1', back })
  );
  assert.equal(route.navSection, 'people');
  assert.equal(route.owner, 'people');
  assert.equal(new URLSearchParams(canonicalWorkbenchHash(route).slice(1)).get('back'), back);
});
test('old ontology graph and organization views still belong to business knowledge', () => {
  for (const view of ['graph', 'organization']) {
    const route = resolveWorkbenchRoute(routeHash({ ontology: 'other', view, filter: '商家' }));
    assert.equal(route.navSection, 'library');
    assert.equal(route.ontology, 'other');
    assert.equal(route.filter, '商家');
  }
});

test('previous term bookmarks open the corresponding subtype and keep other filters', () => {
  for (const [subview, key, child] of [
    ['explore', 'kind', 'concept:term'],
    ['list', 'claimType', 'fact:termDefinition'],
  ]) {
    const legacy = routeHash({
      module: 'ontology',
      ontology: 'ops',
      view: 'library',
      subview,
      onlyTerms: true,
      filter: '黑五网一',
      claimStatus: 'usable',
      id: 'chosen',
    });
    const updated = resolveWorkbenchRoute(legacy);
    assert.equal(updated[key], child);
    assert.equal(updated.filter, '黑五网一');
    assert.equal(updated.id, 'chosen');
    assert.equal(updated.claimStatus, 'usable');
    const hash = canonicalWorkbenchHash(updated);
    assert.doesNotMatch(hash, /onlyTerms/);
    assert.deepEqual(resolveWorkbenchRoute(hash), updated);
  }
  assert.equal(
    resolveWorkbenchRoute('#module=ontology&view=library&onlyTerms=false&kind=concept').kind,
    'concept'
  );
  assert.equal(
    resolveWorkbenchRoute(
      '#module=ontology&view=library&subview=list&claimType=assignment&onlyTerms=true'
    ).claimType,
    'assignment'
  );
});

test('explicit empty graph filters survive canonicalization', () => {
  const route = resolveWorkbenchRoute('#module=ontology&view=graph&kinds=&emphasis=&selectedIds=');
  const params = new URLSearchParams(canonicalWorkbenchHash(route).slice(1));
  for (const key of ['kinds', 'emphasis', 'selectedIds']) {
    assert.equal(params.has(key), true);
    assert.equal(params.get(key), '');
  }
});

test('legacy ontology and material source lists resolve to their corresponding libraries', () => {
  assert.equal(resolveWorkbenchRoute('#module=ontology&view=sources').view, 'library');
  assert.equal(resolveWorkbenchRoute('#module=materials&view=sources').view, 'library');
});

test('goal projects have their own workspace, while old project links keep their ontology reader', () => {
  const current = resolveWorkbenchRoute('#module=projects&view=projects&id=goal-123&entry=event-2');
  assert.equal(current.owner, 'projects');
  assert.equal(current.navSection, 'goal-123');
  assert.equal(current.entry, 'event-2');
  assert.equal(resolveWorkbenchRoute('#module=projects').owner, 'projects');
  assert.equal(resolveWorkbenchRoute('#view=projects&ontology=ops&id=workspace').owner, 'ontology');
});

test('empty root hash and explicit home route open the workbench home module', () => {
  const root = resolveWorkbenchRoute('');
  assert.deepEqual(
    [root.module, root.view, root.owner, root.navSection],
    ['home', 'home', 'home', 'home']
  );
  const explicit = resolveWorkbenchRoute('#module=home');
  assert.deepEqual(
    [explicit.module, explicit.view, explicit.owner, explicit.navSection],
    ['home', 'home', 'home', 'home']
  );
  assert.equal(resolveWorkbenchRoute('#ontology=ops').module, 'ontology');
});
