import test from 'node:test';
import assert from 'node:assert/strict';
import { createOntologyWorkspace } from '../../public/ontology/ontology-workspace.mjs';
import { createExplorationView } from '../../public/ontology/exploration-view.mjs';
import { BUILTIN_TYPES } from '../../src/workbench/knowledge/knowledge-model.mjs';
import {
  typeName,
  knowledgeTypeName,
  objectsOf,
  relatedKnowledge,
  usableKnowledgeCounts,
  filterKnowledge,
  filterObjects,
  knowledgeExcerpt,
  knowledgeSearchPattern,
  relationRules,
  ruleClaims,
} from '../../public/ontology/ontology-model.mjs';
import { TERM_CONCEPT_FILTER, TERM_DEFINITION_FILTER } from '../../public/core/workbench-route.mjs';
import {
  buildExplorationGraph,
  explorationNeighbors,
} from '../../public/ontology/knowledge-graph.mjs';
import {
  createViewMemory,
  normalizeWorkspaceRoute,
  workspaceDefaults,
} from '../../public/core/workspace-state.mjs';

const records = [
  ...BUILTIN_TYPES,
  {
    id: 'topic',
    kind: 'concept',
    name: '让价率',
    aliases: ['让利比例'],
    fields: { category: '指标' },
  },
  { id: 'role', kind: 'role', name: '负责人' },
  { id: 'unit', kind: 'orgUnit', name: '运营组织' },
  { id: 'person', kind: 'person', name: '人员' },
  { id: 'isolated', kind: 'concept', name: '无关联主题' },
];
const claims = [
  {
    id: 'assignment',
    claimType: 'assignment',
    name: '任职',
    text: '负责指标口径',
    personId: 'person',
    roleId: 'role',
    orgUnitId: 'unit',
    usable: true,
  },
  {
    id: 'relation',
    claimType: 'relation',
    name: '负责',
    fromId: 'role',
    toId: 'topic',
    relationType: 'responsible_for',
    usable: true,
  },
  {
    id: 'fact',
    claimType: 'fact',
    name: '计算口径',
    objectId: 'topic',
    scope: { orgUnitId: 'unit' },
    text: '指标规则',
    usable: true,
  },
  {
    id: 'withdrawn',
    claimType: 'relation',
    fromId: 'topic',
    toId: 'isolated',
    relationType: 'related',
    usable: false,
  },
];
test('object counts, knowledge filters and rule counts refer to the same distinct records', () => {
  assert.equal(objectsOf(records, BUILTIN_TYPES).length, 5);
  assert.equal(relatedKnowledge(claims, 'topic', { usable: true }).length, 2);
  assert.equal(
    relatedKnowledge(claims, 'unit', { usable: true }).length,
    1,
    'scope references do not become object facts or assignment edges'
  );
  assert.deepEqual(
    filterKnowledge(claims, records, { objectFilter: 'topic', claimStatus: 'usable' }).map(
      c => c.id
    ),
    ['relation', 'fact']
  );
  assert.equal(
    filterObjects(objectsOf(records, BUILTIN_TYPES), claims, { filter: '让利比例' }).length,
    1
  );
  const rule = relationRules(BUILTIN_TYPES).find(r => r.id === 'role:responsible_for:concept');
  assert.deepEqual(
    ruleClaims(rule, claims, records).map(c => c.id),
    ['relation']
  );
  const custom = {
    kind: 'type',
    id: 'type-extra',
    typeKey: 'extra',
    name: '外部系统',
    relations: [{ key: 'owns', label: '拥有', targetTypes: ['concept'] }],
  };
  assert.equal(typeName(custom), '外部系统');
  assert.ok(relationRules([...BUILTIN_TYPES, custom]).some(r => r.id === 'extra:owns:concept'));
});
test('acronyms and aliases find published definitions before campaign mentions in both directories', () => {
  const campaign = {
    id: 'event',
    kind: 'concept',
    name: '大促排期',
    aliases: ['黑五网一'],
    fields: { category: '活动' },
  };
  const term = {
    id: 'term',
    kind: 'concept',
    name: 'BFCM',
    aliases: ['Black Friday Cyber Monday', '黑五网一'],
    fields: { category: '术语' },
  };
  const otherSense = {
    id: 'other',
    kind: 'concept',
    name: 'BFCM',
    fields: { category: '业务术语' },
  };
  const metric = {
    id: 'metric',
    kind: 'concept',
    name: 'GMV',
    aliases: ['商品交易总额'],
    fields: { category: '指标' },
  };
  const objects = [campaign, term, otherSense, metric];
  const facts = [
    {
      id: 'date',
      claimType: 'fact',
      objectId: 'event',
      name: 'BFCM 排期',
      text: '黑五网一',
      usable: true,
    },
    { id: 'sales', claimType: 'fact', objectId: 'metric', name: '销售结果', usable: true },
    { id: 'edge', claimType: 'relation', fromId: 'term', toId: 'event', usable: true },
    { id: 'mention', claimType: 'fact', objectId: 'term', termDefinition: false, usable: true },
    { id: 'definition', claimType: 'fact', objectId: 'term', name: '释义与团队用名', usable: true },
    {
      id: 'metric-name',
      claimType: 'fact',
      objectId: 'metric',
      name: '指标全称',
      termDefinition: true,
      usable: true,
    },
    { id: 'prior', claimType: 'fact', objectId: 'term', name: '原来的叫法', usable: false },
  ];
  const ids = items => items.map(item => item.id);
  assert.deepEqual(ids(filterObjects(objects, facts)), ids(objects));
  assert.deepEqual(ids(filterKnowledge(facts, objects)), ids(facts));
  assert.deepEqual(ids(filterObjects(objects, facts, { kind: 'concept' })), ids(objects));
  assert.deepEqual(ids(filterObjects(objects, facts, { kind: TERM_CONCEPT_FILTER })), [
    'term',
    'other',
  ]);
  assert.deepEqual(
    ids(filterObjects(objects, facts, { kind: TERM_CONCEPT_FILTER, onlyRelated: true })),
    ['term']
  );
  assert.deepEqual(ids(filterObjects(objects, facts, { filter: ' bFcM ' })).slice(0, 2), [
    'term',
    'other',
  ]);
  for (const filter of ['bFcM', '黑五网一', 'Black  Friday Cyber Monday']) {
    assert.equal(filterObjects(objects, facts, { filter })[0].id, 'term');
    assert.equal(
      filterKnowledge(facts, objects, { filter, claimStatus: 'usable' })[0].id,
      'definition'
    );
  }
  assert.deepEqual(
    ids(filterKnowledge(facts, objects, { claimType: 'fact', claimStatus: 'usable' })),
    ['date', 'sales', 'mention', 'definition', 'metric-name']
  );
  assert.deepEqual(
    ids(
      filterKnowledge(facts, objects, { claimType: TERM_DEFINITION_FILTER, claimStatus: 'usable' })
    ),
    ['definition', 'metric-name']
  );
  assert.deepEqual(
    ids(
      filterKnowledge(facts, objects, {
        claimType: TERM_DEFINITION_FILTER,
        claimStatus: 'unavailable',
      })
    ),
    ['prior']
  );
  assert.deepEqual(
    ids(
      filterKnowledge(facts, objects, {
        claimType: TERM_DEFINITION_FILTER,
        objectFilter: 'metric',
        filter: '商品交易总额',
      })
    ),
    ['metric-name']
  );
  assert.deepEqual(ids(filterKnowledge(facts, objects, { claimType: 'relation' })), ['edge']);
  assert.equal(
    knowledgeTypeName(
      facts.find(f => f.id === 'metric-name'),
      metric
    ),
    '事实与规则 / 术语释义'
  );
  assert.equal(
    knowledgeTypeName(
      facts.find(f => f.id === 'mention'),
      term
    ),
    '事实与规则'
  );
});
test('knowledge sorting applies to all matches and obsolete bookmark filters leave every match visible', () => {
  const objects = [{ id: 'event', name: '活动', aliases: ['黑五大促'] }];
  const facts = [
    { id: 'object', name: '活动 10', objectId: 'event', updatedAt: '2026-11-18', usable: true },
    {
      id: 'body',
      name: '活动 2',
      text: '本次黑五调整了排期',
      updatedAt: '2026-11-20',
      usable: true,
      confirmedAt: '2026-11-21',
    },
    { id: 'title', name: '黑五排期', updatedAt: '2026-11-17', usable: true },
    { id: 'old', name: '历史黑五', updatedAt: '2026-11-22', usable: false },
    { id: 'undated', name: '活动 11', text: '早期黑五记录', usable: true },
  ];
  const ids = query =>
    filterKnowledge(facts, objects, { claimStatus: 'usable', ...query }).map(c => c.id);
  assert.deepEqual(ids({}), ['body', 'object', 'title', 'undated']);
  assert.deepEqual(ids({ filter: '黑五' }), ['title', 'body', 'undated', 'object']);
  assert.deepEqual(ids({ filter: '黑五', knowledgeSort: 'updated' }), [
    'body',
    'object',
    'title',
    'undated',
  ]);
  assert.deepEqual(ids({ filter: '黑五', knowledgeSort: 'name' }), [
    'title',
    'body',
    'object',
    'undated',
  ]);
  assert.deepEqual(ids({ filter: '黑五', confirmation: 'confirmed' }), ids({ filter: '黑五' }));
  assert.deepEqual(ids({ filter: '黑五', confirmation: 'unconfirmed' }), ids({ filter: '黑五' }));
  assert.deepEqual(
    facts.map(c => c.id),
    ['object', 'body', 'title', 'old', 'undated']
  );
});
test('the object directory supports recency and pinyin while graph search ranks matching names and aliases', () => {
  const objects = [
    { id: 'mention', kind: 'concept', name: '指标 10', updatedAt: '2026-11-21' },
    { id: 'alias', kind: 'concept', name: '指标 2', aliases: ['黑五'], updatedAt: '2026-11-15' },
    { id: 'title', kind: 'role', name: '黑五运营', updatedAt: '2026-11-19' },
  ];
  const linked = [{ objectId: 'mention', usable: true, text: '黑五统计口径' }];
  const ids = (options = {}) =>
    filterObjects(objects, linked, { filter: '黑五', ...options }).map(o => o.id);
  assert.deepEqual(ids(), ['alias', 'title', 'mention']);
  assert.deepEqual(ids({ objectSort: 'updated' }), ['mention', 'title', 'alias']);
  assert.deepEqual(ids({ objectSort: 'name' }), ['title', 'alias', 'mention']);
  assert.deepEqual(ids({ namesOnly: true }), ['alias', 'title']);
  assert.deepEqual(ids({ namesOnly: true, kind: 'role' }), ['title']);
  assert.deepEqual(ids({ filter: '', namesOnly: true }), ['mention', 'title', 'alias']);
  assert.deepEqual(
    objects.map(o => o.id),
    ['mention', 'alias', 'title']
  );
});
test('count sorting uses the displayed usable knowledge and source citations across all matching rows', () => {
  const objects = [
    { id: 'empty', name: '运营组 A', updatedAt: '2026-11-22' },
    { id: 'role', name: '运营组 B', updatedAt: '2026-11-20' },
    { id: 'unit', name: '运营组 C', updatedAt: '2026-11-21' },
  ];
  const evidence = [
    { sourceId: 'source', blockId: 'one' },
    { sourceId: 'source', blockId: 'two' },
  ];
  const facts = [
    {
      id: 'edge',
      name: '运营协作',
      fromId: 'unit',
      toId: 'unit',
      usable: true,
      updatedAt: '2026-11-20',
      evidence,
    },
    {
      id: 'task',
      name: '运营职责',
      roleId: 'role',
      orgUnitId: 'unit',
      usable: true,
      updatedAt: '2026-11-21',
      evidence,
    },
    {
      id: 'rule',
      name: '运营说明',
      objectId: 'role',
      scope: { orgUnitId: 'empty' },
      usable: true,
      updatedAt: '2026-11-22',
    },
    {
      id: 'old',
      name: '运营旧规',
      objectId: 'empty',
      usable: false,
      evidence: [...evidence, { sourceId: 'another' }],
    },
  ];
  const counts = usableKnowledgeCounts(facts);
  assert.deepEqual(
    objects.map(o => counts.get(o.id) || 0),
    [0, 2, 2]
  );
  const query = { filter: '运营', objectSort: 'count' };
  const ids = items => items.map(item => item.id);
  assert.deepEqual(ids(filterObjects(objects, facts, query)), ['unit', 'role', 'empty']);
  assert.deepEqual(ids(filterObjects(objects, facts, query, counts)), ['unit', 'role', 'empty']);
  assert.deepEqual(
    ids(
      filterKnowledge(facts, objects, {
        filter: '运营',
        claimStatus: 'usable',
        knowledgeSort: 'count',
      })
    ),
    ['task', 'edge', 'rule']
  );
  assert.deepEqual(ids(filterKnowledge(facts, objects, { knowledgeSort: 'count' })), [
    'old',
    'task',
    'edge',
    'rule',
  ]);
});
test('body excerpts show literal keywords in context even near the end of long text', () => {
  const pattern = knowledgeSearchPattern('  Bf.C+   [Q]  ');
  const body = '前文'.repeat(125) + '核对 BF.C+  [Q] 的结果' + '后文'.repeat(120);
  assert.equal(pattern.test('BFxCCC Q'), false);
  assert.match(knowledgeExcerpt(body, pattern), /^…[前文]{1,12}核对 BF\.C\+ \[Q\] 的结果.*…$/u);
  assert.equal(knowledgeExcerpt('短正文', null), '短正文');
  assert.equal(knowledgeSearchPattern('  '), null);
});
test('free exploration preserves evidence, expands all assignment participants and never invents hidden links', () => {
  let graph = buildExplorationGraph(records, claims);
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.relationshipCount, 2);
  assert.equal(graph.edges.length, 3);
  graph = buildExplorationGraph(records, claims, { kinds: ['person', 'orgUnit', 'concept'] });
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.nodes.length, 3);
  const groups = explorationNeighbors(records, claims, ['person'], ['person']);
  assert.deepEqual(groups[0].ids.sort(), ['role', 'unit']);
  graph = buildExplorationGraph(records, claims, {
    mode: 'local',
    ids: ['person', 'role', 'unit'],
  });
  assert.equal(graph.relationshipCount, 1);
  assert.equal(graph.edges.length, 2);
  assert.equal(
    graph.nodes.some(n => n.id === 'isolated'),
    false
  );
});
test('a project deep link renders the native exploration tools and a single shared canvas', t => {
  const previous = globalThis.document;
  globalThis.document = { addEventListener() {} };
  t.after(() => {
    globalThis.document = previous;
  });
  const data = { groups: [], rows: [] },
    scope = {
      id: 'topic',
      type: 'project',
      name: '项目',
      current: data,
      cited: { ...data, knowledge: [] },
    };
  const state = {
    ontology: 'ops',
    view: 'graph',
    teamScope: 'topic',
    data: { teamScopes: [scope] },
  };
  const view = createExplorationView({
    state,
    records: () => records,
    types: () => BUILTIN_TYPES,
    claims: () => claims,
    record: id => records.find(r => r.id === id),
    filterSelect: () => '',
    scope: () => '',
  });
  const html = view.html();
  for (const action of [
    'ex-new',
    'ex-global',
    'ex-list',
    'ex-save',
    'ex-home',
    'ex-fit',
    'ow-expand',
    'ex-settings',
    'ex-zoom-in',
    'ex-zoom-out',
  ])
    assert.ok(html.includes('data-action="' + action + '"'), action);
  for (const kind of ['concept', 'orgUnit', 'person', 'role'])
    assert.ok(html.includes('data-ex-kind="' + kind + '"'));
  assert.equal(html.match(/id="network-canvas"/g)?.length, 1);
  assert.match(html, /id="graph-search"/);
  assert.match(html, /data-team-control="overlay"/);
  assert.doesNotMatch(html, /id="team-network"/);
});
test('an unbound project link keeps the real business graph and distinguishes an unavailable directory', t => {
  const previous = globalThis.document;
  globalThis.document = { addEventListener() {} };
  t.after(() => {
    globalThis.document = previous;
  });
  const state = { ontology: 'ops', view: 'graph', teamScope: 'topic', data: { teamScopes: [] } };
  const view = createExplorationView({
    state,
    records: () => records,
    types: () => BUILTIN_TYPES,
    claims: () => claims,
    record: id => records.find(r => r.id === id),
    filterSelect: () => '',
    scope: () => '',
  });
  const html = view.html();
  assert.ok(html.includes('id="network-canvas"') && html.includes('id="graph-search"'));
  assert.match(html, /局部探索 · 1 个起点/);
  assert.match(html, /当前可见的名册中还没有这个项目的分工/);
  assert.doesNotMatch(html, /data-team-control="overlay"|data-action="team-rosters"/);
  state.data.organizationError = '名册暂时无法读取，请刷新重试。';
  assert.match(view.html(), /名册暂时无法读取/);
  assert.doesNotMatch(view.html(), /还没有这个项目的分工/);
  state.teamScope = 'company';
  assert.match(view.html(), /公司组织名册/);
});
test('only the full graph and local canvas offer a return to the ontology overview', async t => {
  const previousDocument = globalThis.document;
  globalThis.document = {
    addEventListener() {},
    getElementById() {
      return null;
    },
  };
  t.after(() => {
    globalThis.document = previousDocument;
  });
  const view = createExplorationView({
    state: { ontology: 'overview-navigation', view: 'graph' },
    records: () => records,
    types: () => BUILTIN_TYPES,
    claims: () => claims,
    record: id => records.find(item => item.id === id),
    filterSelect: () => '',
    render() {},
  });
  function checkOverview() {
    const html = view.html();
    assert.match(html, /<h2[^>]*>本体全景<\/h2>/);
    assert.match(html, /data-action="ex-network"/);
    assert.doesNotMatch(html, /data-action="ex-global"/);
  }
  checkOverview();
  for (const action of ['ex-network', 'ex-new']) {
    await view.handle(action, {});
    const canvas = view.html();
    assert.match(canvas, /id="network-canvas"/);
    assert.match(canvas, /data-action="ex-global"[^>]*>返回本体全景</);
    await view.handle('ex-global', {});
    checkOverview();
  }
});
test('view memory isolates ontology, guide/summary and exploration/list state and maps legacy addresses', () => {
  const data = new Map(),
    memory = createViewMemory({
      getItem: key => data.get(key),
      setItem: (key, value) => data.set(key, value),
    });
  const state = {
    ...structuredClone(workspaceDefaults),
    ontology: 'ops',
    view: 'guide',
    subview: 'guide',
  };
  memory.remember(state, 450);
  memory.remember({ ...state, subview: 'summary' }, 90);
  memory.remember(
    {
      ...state,
      view: 'library',
      subview: 'explore',
      filter: '指标',
      kind: TERM_CONCEPT_FILTER,
      selectedIds: ['topic'],
    },
    250
  );
  memory.remember({ ...state, view: 'library', subview: 'list', filter: '任职' }, 110);
  assert.equal(memory.restore('ops', 'guide', 'guide').scroll, 450);
  assert.equal(memory.restore('ops', 'guide').subview, 'summary');
  assert.equal(memory.restore('ops', 'library', 'explore').filter, '指标');
  assert.equal(memory.restore('other', 'library', 'explore').filter, '');
  assert.equal(memory.restore('ops', 'library', 'explore').kind, TERM_CONCEPT_FILTER);
  assert.equal(memory.restore('ops', 'library', 'list').claimType, 'all');
  assert.equal(memory.restore('other', 'library', 'explore').kind, 'all');
  const saved = memory.read('ops');
  Object.assign(saved.routes['library/list'], {
    onlyTerms: true,
    claimType: 'fact',
    id: 'definition',
  });
  memory.write('ops', saved);
  const restored = memory.restore('ops', 'library', 'list');
  assert.equal(restored.claimType, TERM_DEFINITION_FILTER);
  assert.equal(restored.id, 'definition');
  assert.equal(Object.hasOwn(restored, 'onlyTerms'), false);
  const legacy = {
    view: 'organization',
    id: 'unit',
    project: 'old',
    graphProject: 'old',
    query: '运营',
  };
  normalizeWorkspaceRoute(legacy);
  assert.equal(legacy.view, 'library');
  assert.equal(legacy.kind, 'orgUnit');
  assert.equal(legacy.id, 'unit');
  assert.equal(legacy.filter, '运营');
  assert.equal(legacy.project, '');
});

test('business readers preserve their originating view, filters and selected object', () => {
  const oldDocument = globalThis.document,
    oldHistory = globalThis.history;
  globalThis.document = { addEventListener() {}, activeElement: { id: 'origin-knowledge' } };
  globalThis.history = { state: {} };
  try {
    const state = {
      ...structuredClone(workspaceDefaults),
      ontology: 'ops',
      view: 'library',
      subview: 'explore',
      id: 'topic',
      filter: '让利比例',
      page: 2,
    };
    const knowledge = claims.map(c => ({ ...c, kind: 'claim' })),
      items = [...records, ...knowledge];
    let renders = 0;
    const workspace = createOntologyWorkspace({
      state,
      records: () => items,
      types: () => BUILTIN_TYPES,
      claims: () => knowledge,
      record: id => items.find(r => r.id === id),
      url() {},
      render() {
        renders++;
      },
    });
    assert.equal(workspace.openRecord('fact'), true);
    assert.equal(state.readingId, 'fact');
    assert.equal(state.id, 'topic');
    assert.equal(state.filter, '让利比例');
    assert.equal(state.page, 2);
    assert.equal(state.subview, 'explore');
    state.view = 'graph';
    state.readingId = '';
    assert.equal(workspace.openRecord('assignment'), true);
    assert.equal(state.view, 'graph');
    assert.equal(state.readingId, 'assignment');
    state.view = 'library';
    state.subview = 'list';
    state.readingId = '';
    state.previewClosed = '1';
    assert.equal(workspace.openRecord('relation'), true);
    assert.equal(state.id, 'relation');
    assert.equal(state.previewClosed, '0');
    assert.equal(state.readingId, '');
    state.source = 'source';
    assert.equal(
      workspace.openRecord('fact'),
      false,
      'source reading owns its navigation and return context'
    );
    assert.equal(renders, 3);
  } finally {
    globalThis.document = oldDocument;
    globalThis.history = oldHistory;
  }
});
test('reading tabs, preview selection and expanded workspace survive per-view memory without crossing ontologies', () => {
  const data = new Map(),
    memory = createViewMemory({
      getItem: key => data.get(key),
      setItem: (key, value) => data.set(key, value),
    });
  const state = {
    ...structuredClone(workspaceDefaults),
    ontology: 'ops',
    view: 'library',
    subview: 'explore',
    id: 'topic',
    objectTab: 'relations',
    readingId: 'assignment',
    expanded: '1',
  };
  memory.remember(state, 600);
  memory.remember(
    { ...state, subview: 'list', id: 'fact', readingId: '', previewClosed: '1', expanded: '0' },
    230
  );
  const explorer = memory.restore('ops', 'library', 'explore'),
    list = memory.restore('ops', 'library', 'list'),
    other = memory.restore('other', 'library', 'explore');
  assert.equal(explorer.id, 'topic');
  assert.equal(explorer.objectTab, 'relations');
  assert.equal(explorer.readingId, 'assignment');
  assert.equal(explorer.expanded, '1');
  assert.equal(explorer.scroll, 600);
  assert.equal(list.id, 'fact');
  assert.equal(list.readingId, '');
  assert.equal(list.previewClosed, '1');
  assert.equal(list.scroll, 230);
  assert.equal(other.readingId, '');
  assert.equal(other.expanded, '0');
});
