import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import {
  recordHash,
  taskReadingContext,
  overviewLookupProofs,
} from '../../src/workbench/knowledge/reading-context.mjs';
import { renderReadingMarkdown, documentHeadings } from '../../public/core/reading-markdown.mjs';
import {
  checkQuestionCoverage,
  composeQuestionOverview,
  writeQuestionGroups,
} from '../../src/workbench/knowledge/overview-questions.mjs';

test('每个问句的简答、知识归属和展示链接一致，同一知识可以回答两个问题', () => {
  const claims = [
    { id: 'scope', name: '范围' },
    { id: 'exception', name: '例外与证据' },
  ];
  const section = '售后 / 规则',
    a = '活动覆盖哪些商品？',
    b = '怎么核对商品例外？';
  const groups = writeQuestionGroups(
    [],
    [
      { section, question: a, numbers: [1, 2], answer: '见 [[1]]，另有类目例外。' },
      { section, question: b, numbers: [2], answer: '核对 [[2]] 和订单类目。' },
    ],
    claims
  );
  const body = composeQuestionOverview('售后按订单条件处理。', [{ section }], groups),
    ids = new Set(claims.map(c => c.id));
  assert.deepEqual(checkQuestionCoverage(body, groups, ids), { questions: 2, claims: 2 });
  assert.throws(() => checkQuestionCoverage(body, [groups[0]], ids), /缺少知识归属/);
  assert.throws(
    () => checkQuestionCoverage(body, [{ ...groups[0], claimIds: ['exception'] }, groups[1]], ids),
    /所引条目/
  );
  assert.throws(() => checkQuestionCoverage(body, groups, new Set(['scope'])), /失效/);
  const html = renderReadingMarkdown(body, {
    questionGroups: groups,
    resolveKnowledge: id => ({ href: '#id=' + id, name: claims.find(c => c.id === id).name }),
  });
  assert.match(html, /本题涉及的 2 条知识/);
  assert.match(html, /本题涉及的 1 条知识/);
  assert.ok(html.indexOf('本题涉及的 2 条知识') < html.indexOf(b));
});
function setup(t) {
  const store = new KnowledgeStore(mkdtempSync(join(tmpdir(), 'luli-reading-')));
  t.after(() => store.close());
  const command = (input, actor = 'human') =>
    store.mutate(
      { operationId: randomUUID(), expectedGeneration: store.publication().generation, ...input },
      { actor, runId: actor === 'agent' ? 'test-run' : null }
    );
  command({
    action: 'batch',
    records: [
      { id: 'ops', kind: 'ontology', name: '测试本体', body: '指南' },
      { id: 'topic', kind: 'concept', ontologyId: 'ops', name: '规则', body: '', fields: {} },
    ],
  });
  return { store, command };
}
test('综述逐分项核对正文里能实际查到的知识，增量只重查改动分项', () => {
  const prior =
    '## 大促\n### 库存\n查业务对象“库存监测”的全部知识。[库存观察](knowledge:stock)\n\n### 价格\n可查[商品价格](knowledge:price)';
  const changed = prior.replace('商品价格', '当届商品价格');
  const stock = { id: 'stock', term: '库存监测', objectId: 'inventory' };
  const price = { id: 'price', term: '当届商品价格', query: '当届商品价格' };
  assert.throws(() => overviewLookupProofs(changed, '', [price]), /库存/);
  assert.throws(
    () => overviewLookupProofs(changed, prior, [{ id: 'price', term: 'price' }]),
    /价格/
  );
  assert.throws(() => overviewLookupProofs(changed, prior, [{ ...price, id: 'other' }]), /价格/);
  assert.deepEqual(
    overviewLookupProofs(changed, '', [stock, price]).map(r => r.section),
    ['大促 / 库存', '大促 / 价格']
  );
  assert.deepEqual(
    overviewLookupProofs(changed, prior, [price]).map(r => r.section),
    ['大促 / 价格']
  );
  assert.deepEqual(overviewLookupProofs(changed, changed, []), []);
});
test('human overview is versioned, shared in full, protected and flags changed referenced knowledge', t => {
  const { store, command } = setup(t),
    body =
      '## 目录\n\n[组织](#组织)\n\n## 组织\n\n[规则](knowledge:topic)\n\n' +
      '按范围核对，保留待确认。😀'.repeat(1400);
  command({ action: 'upsert', record: { id: 'ops', overview: body } });
  const doc = store.summary('ops').document;
  assert.equal(doc.body, body);
  assert.equal(doc.stale, false);
  assert.equal(doc.humanModified, true);
  let offset = 0,
    full = '',
    version;
  do {
    const page = store.readContext('ops', { section: 'summary', offset });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12000);
    full += page.items.map(item => item.body).join('');
    version ??= page.version;
    assert.equal(page.version, version);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(full, body);
  const denied = command(
    { action: 'upsert', record: { id: 'ops', overview: '覆盖人工综述' } },
    'agent'
  );
  assert.equal(denied.proposalIds.length, 1);
  assert.equal(store.summary('ops').document.body, body);
  command({ action: 'upsert', record: { id: 'topic', body: '规则范围变化' } });
  assert.equal(store.summary('ops').document.stale, true);
  assert.equal(store.summary('ops', { projectId: 'absent' }).document, null);
  command({ action: 'upsert', record: { id: 'ops', overview: body + '\n补充说明' } });
  const current = store.summary('ops').document;
  assert.equal(current.revision, 2);
  assert.equal(current.knowledgeSync.state, 'pending');
  assert.equal(
    store.contributions('ops').find(item => item.id === current.knowledgeSync.id).submitted
      .previousOverview,
    body
  );
  const before = store.publication().generation;
  assert.throws(
    () =>
      command({
        action: 'upsert',
        record: { id: 'ops', overview: '[不属于本体](knowledge:unknown)' },
      }),
    /综述引用/
  );
  assert.equal(store.publication().generation, before);
});
test('guide fragments and task prefetch preserve the same document; long background is explicitly paged', t => {
  const { store, command } = setup(t),
    body = '## 阅读原则\n\n' + '正文与依据保持一致。'.repeat(600);
  command({
    action: 'upsert',
    record: { id: 'ops', body, overview: '## 组织\n\n组织分行业和横向。' },
  });
  let offset = 0,
    full = '';
  do {
    const page = store.readContext('ops', { section: 'guide', offset });
    full += page.items.map(item => item.body).join('');
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(full, body);
  const ontology = store.snapshot.records.find(item => item.id === 'ops'),
    doc = store.overviewDocument('ops');
  const fullContext = taskReadingContext(ontology, doc);
  assert.equal(fullContext.mode, 'full');
  assert.equal(JSON.parse(fullContext.text).guide, body);
  assert.equal(JSON.parse(fullContext.text).overview, doc.body);
  const paged = taskReadingContext(ontology, doc, { maxChars: 100 });
  assert.equal(paged.mode, 'paged');
  assert.equal(JSON.parse(paged.text).guide.read.section, 'guide');
  assert.equal(JSON.parse(paged.text).overview.read.section, 'summary');
});
test('pending copy revisions retain evidence, history, review state and unrelated stale bases', t => {
  const { store, command } = setup(t);
  command({
    action: 'upsert',
    record: { id: 'legacy', kind: 'ontology', name: '沿用任职知识的本体', body: '' },
  });
  command({
    action: 'batch',
    records: [
      {
        id: 'org',
        kind: 'orgUnit',
        ontologyId: 'legacy',
        name: '横向团队',
        fields: { unitType: '行业' },
      },
      { id: 'role', kind: 'role', ontologyId: 'legacy', name: '行业负责人', fields: {} },
      {
        id: 'person',
        kind: 'person',
        ontologyIds: ['legacy'],
        name: '甲',
        fields: {},
        aliases: [],
      },
    ],
  });
  const result = command({
    action: 'upsert',
    forceReview: true,
    record: {
      id: 'assignment',
      kind: 'claim',
      ontologyId: 'legacy',
      name: '行业任职',
      text: '甲为行业负责人',
      claimType: 'assignment',
      personId: 'person',
      roleId: 'role',
      orgUnitId: 'org',
      evidence: [],
    },
  });
  const payload = () =>
      JSON.parse(
        store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(result.proposalIds[0])
          .payload
      ),
    prior = payload();
  const revision = {
    id: prior.id,
    expectedHash: recordHash(prior),
    title: '组织对接任职',
    reason: '按用户修正组织性质，任职仍待确认',
    records: [{ id: 'assignment', name: '组织对接任职', text: '甲为组织负责人' }],
  };
  const input = {
    action: 'batch',
    records: [
      { id: 'org', fields: { unitType: '横向组织' } },
      { id: 'role', name: '组织负责人' },
    ],
    proposalRevisions: [revision],
  };
  assert.throws(() => command(input, 'agent'), /只能由用户/);
  assert.throws(
    () =>
      command({
        ...input,
        proposalRevisions: [{ ...revision, records: [{ id: 'assignment', personId: 'someone' }] }],
      }),
    /不能改变任职/
  );
  assert.equal(store.snapshot.records.find(item => item.id === 'org').fields.unitType, '行业');
  command(input);
  const revised = payload();
  assert.equal(revised.amendments.length, 1);
  assert.deepEqual(revised.records[0].evidence, prior.records[0].evidence);
  assert.equal(
    store.snapshot.records.some(item => item.id === 'assignment'),
    false
  );
  assert.equal(
    store.bootstrap('legacy').proposals.find(item => item.id === prior.id).targetChanged,
    false
  );
  assert.equal(
    store.bootstrap('legacy').proposals.find(item => item.id === prior.id).state,
    'pending'
  );
  command({ action: 'upsert', record: { id: 'person', body: '对象已变化' } });
  command({ ...input, proposalRevisions: [{ ...revision, expectedHash: recordHash(revised) }] });
  assert.equal(payload().baseHashes.person, prior.baseHashes.person);
  assert.equal(
    store.bootstrap('legacy').proposals.find(item => item.id === prior.id).targetChanged,
    true
  );
  assert.throws(
    () => command({ action: 'review', proposalId: prior.id, decision: 'accepted' }),
    /已修改/
  );
});
test('Markdown renders readable tables, safe links and focusable TOC without raw HTML or executable links', () => {
  const body =
    '## 目录\n\n1. [组织与职责](#组织与职责)\n\n## 组织与职责\n\n| 组织 | 性质 |\n| --- | --- |\n| MAI | **横向** |\n\n[知识](knowledge:topic) [危险](javascript:alert(1)) <img src=x onerror=alert(1)>\n\n## 组织与职责';
  const html = renderReadingMarkdown(body, {
    prefix: 'overview',
    resolveKnowledge: () => ({ href: '#ontology=ops&view=library&id=topic' }),
  });
  assert.match(html, /<table>/);
  assert.match(html, /<strong>横向<\/strong>/);
  assert.match(html, /data-target="overview-组织与职责"/);
  assert.match(html, /tabindex="-1"/);
  assert.match(html, /id="overview-组织与职责-1"/);
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes('<img'));
  assert.match(html, /&lt;img/);
  assert.match(html, /#ontology=ops&amp;view=library/);
  assert.equal(documentHeadings(body).length, 3);
});

test('inserted knowledge references support escaped brackets in business names', () => {
  const html = renderReadingMarkdown(String.raw`[工具 \[试用\]](knowledge:tool)`, {
    resolveKnowledge: () => ({ href: '#ontology=ops&view=library&id=tool' }),
  });
  assert.match(html, /<a /);
  assert.ok(html.includes('工具 [试用]'));
});
