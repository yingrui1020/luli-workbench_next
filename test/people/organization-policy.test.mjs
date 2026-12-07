import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { reviewWork, proposalHash } from '../../src/workbench/agents/agent-review-flow.mjs';
import { frozenGuide, guideStillCurrent } from '../../src/workbench/knowledge/business-scope.mjs';
import {
  organizationPolicy,
  directoryPolicyVersion,
  updateDirectoryGuide,
  directoryBooks,
  organizationBooksFor,
} from '../../src/people/organization-scope.mjs';

function fixture(t) {
  const store = new KnowledgeStore(mkdtempSync(join(tmpdir(), 'luli-directory-policy-')));
  t.after(() => store.close());
  const write = (input, context = { actor: 'human' }) =>
    store.mutate(
      { operationId: randomUUID(), expectedGeneration: store.publication().generation, ...input },
      context
    );
  write({
    action: 'batch',
    records: [
      { id: 'ops', kind: 'ontology', name: '测试业务', body: '', constructionMode: 'manual' },
      {
        id: 'event',
        kind: 'concept',
        ontologyId: 'ops',
        name: '本届活动',
        fields: { category: '活动' },
      },
      { id: 'team', kind: 'orgUnit', ontologyId: 'ops', name: '设计', fields: {} },
      { id: 'owner', kind: 'role', ontologyId: 'ops', name: '设计负责人', fields: {} },
      { id: 'individual', kind: 'person', ontologyIds: ['ops'], name: '测试参与者', fields: {} },
    ],
  });
  return { store, write };
}
const fact = {
  id: 'rule',
  name: '物料审核',
  text: '物料上线前由设计负责人审核。',
  kind: 'claim',
  ontologyId: 'ops',
  claimType: 'fact',
  objectId: 'event',
};
const assignment = {
  ...fact,
  id: 'post',
  name: '本届分工',
  text: '测试参与者负责本届设计。',
  claimType: 'assignment',
  personId: 'individual',
  roleId: 'owner',
  orgUnitId: 'team',
};

test('届次、项目和公司分别绑定，跨届端点需逐条明确范围', () => {
  const books = [
    { id: 'company', type: 'company' },
    { id: 'other-dept', type: 'company' },
    {
      id: 'a',
      type: 'project',
      ontologyId: 'ops',
      ontologyObjectId: 'edition-a',
      sourceId: 'shared',
    },
    {
      id: 'b',
      type: 'project',
      ontologyId: 'ops',
      ontologyObjectId: 'edition-b',
      sourceId: 'shared',
    },
    { id: 'elsewhere', type: 'project', ontologyId: 'elsewhere', ontologyObjectId: 'edition-a' },
  ];
  const scope = {
    ontologyId: 'ops',
    companyBookId: 'company',
    projectLinks: [{ id: 'work-project', bookId: 'a', sourceIds: ['follow-up'] }],
  };
  const ids = extra => organizationBooksFor(books, { ...scope, ...extra }).map(b => b.id);
  assert.deepEqual(ids({ sourceIds: ['shared'] }), ['company']);
  assert.deepEqual(ids({ sourceIds: ['different'], activityObjectId: 'edition-a' }), [
    'company',
    'a',
  ]);
  assert.deepEqual(ids({ objectIds: ['edition-a', 'edition-b'] }), ['company']);
  assert.deepEqual(ids({ sourceIds: ['shared'], projectId: 'work-project' }), ['company', 'a']);
  assert.deepEqual(ids({ sourceIds: ['follow-up'] }), ['company', 'a']);
  assert.deepEqual(
    directoryBooks(books, { ontologyId: 'unrelated', projectLinks: scope.projectLinks }),
    []
  );
});

test('分工变化只使引用当前职责的知识和综述待核，历史引用保留', t => {
  const { store, write } = fixture(t);
  const refs = [
    { id: 'ref', version: 1, parentId: 'chapter', current: true, bookFrom: 2, bookThrough: 4 },
  ];
  const book = {
    id: 'book',
    version: 4,
    ontologyId: 'ops',
    ontologyObjectId: 'event',
    type: 'project',
    refs,
    groups: [{ id: 'chapter', version: 1, current: true, bookFrom: 1, bookThrough: 4 }],
  };
  store.organizationBooks = () => [book];
  const ref = {
    id: 'ref',
    bookId: 'book',
    version: 1,
    bookVersion: 4,
    teamRef: { id: 'chapter', version: 1 },
  };
  assert.throws(
    () => store.checkOrganization({ ...fact, organizationRefs: [{ ...ref, bookVersion: 1 }] }),
    /名册版本/
  );
  for (const [id, organizationUse] of [
    ['now', 'current'],
    ['then', 'historical'],
  ])
    write({ action: 'upsert', record: { ...fact, id, organizationRefs: [ref], organizationUse } });
  write({ action: 'upsert', record: fact });
  write({
    action: 'upsert',
    record: {
      id: 'ops',
      overview: '联系[当值人员](knowledge:now)，历史见[当时分工](knowledge:then)。',
    },
  });
  const claims = () =>
    new Map(store.readContext('ops', { section: 'claims' }).items.map(c => [c.id, c]));
  assert.ok(claims().get('now').usable);
  assert.equal(store.overviewDocument('ops').stale, false);
  refs[0].current = false;
  assert.equal(claims().get('now').answerPolicy, 'qualified');
  assert.equal(claims().get('now').usable, false);
  assert.equal(claims().get('then').usable, true);
  assert.ok(claims().get('rule').usable);
  assert.deepEqual(claims().get('then').organizationRefs, [ref]);
  assert.deepEqual(store.overviewDocument('ops').changed, [{ kind: 'organization', id: 'now' }]);
});

test('空名册和部分覆盖使用同一知识结构，阻止旧式写入并保留有据可查的业务规则', t => {
  const { store, write } = fixture(t);
  const sources = [{ id: 'one' }, { id: 'two' }],
    book = { id: 'book', ontologyId: 'ops', sourceId: 'one', type: 'project' };
  for (const books of [[], [book], [{ ...book, knowledgeSourceIds: ['two'] }]])
    assert.deepEqual(
      organizationPolicy('ops', books, sources, []).knowledgeTypes.map(t => t.key),
      ['fact', 'relation']
    );
  assert.deepEqual(
    organizationPolicy('other', [], sources, []).knowledgeTypes.map(t => t.key),
    ['fact', 'assignment', 'relation']
  );
  const boot = store.bootstrap('ops'),
    structure = store.readContext('ops', { section: 'structure' });
  assert.deepEqual(structure.knowledgeTypes, boot.knowledgeTypes);
  assert.deepEqual(structure.items, boot.types);
  assert.equal(store.ontologyContext('ops').organizationPolicy.owner, 'people');
  assert.ok(!structure.items.flatMap(t => t.relations).some(r => r.key === 'parent'));
  assert.match(structure.items.find(t => t.typeKey === 'role').description, /名册/);
  for (const record of [
    assignment,
    { ...assignment, claimType: 'fact' },
    {
      ...fact,
      id: 'hierarchy',
      claimType: 'relation',
      relationType: 'parent',
      fromId: 'team',
      toId: 'team',
    },
  ]) {
    assert.throws(() => write({ action: 'upsert', record }), /人员管理/);
    assert.throws(
      () =>
        write({ action: 'batch', records: [record, fact] }, { actor: 'agent', runId: 'old-run' }),
      /人员管理/
    );
  }
  write({
    action: 'upsert',
    record: {
      ...fact,
      organizationHistory: 'history:assignment',
      usable: false,
      answerPolicy: 'blocked',
    },
  });
  const rule = store.recordForReading(fact, 'ops');
  assert.equal(rule.organizationHistory, undefined);
  assert.equal(rule.usable, true);
  assert.equal(rule.answerPolicy, 'usable');
  assert.equal(
    Object.hasOwn(
      store.snapshot.records.find(r => r.id === fact.id),
      'usable'
    ),
    false
  );
  write({
    action: 'upsert',
    record: {
      ...fact,
      id: 'approval',
      claimType: 'relation',
      fromId: 'owner',
      toId: 'event',
      relationType: 'responsible_for',
    },
  });
  assert.equal(store.summary('ops').count, 2);
  // Restore a publication written by the previous release, without going through today's writer.
  const old = {
    ...assignment,
    body: assignment.text,
    state: 'adopted',
    scope: {},
    evidence: [],
    version: 1,
  };
  Store.prototype.publish.call(store, [...store.snapshot.records, old], {
    action: 'fixture',
    actor: 'system',
    recordId: old.id,
  });
  const read = store.recordDetail(old.id).record;
  assert.equal(read.answerPolicy, 'blocked');
  assert.equal(read.organizationHistory, 'history:assignment');
  assert.equal(store.summary('ops').count, 2);
  assert.throws(
    () =>
      write({ action: 'upsert', record: { id: old.id, claimType: 'fact', text: '改成普通事实' } }),
    /历史任职/
  );
  assert.throws(() => store.publish(store.snapshot.records, { changedIds: [old.id] }), /人员管理/);
});

test('旧审查重新核对分工语义，当前审查签名只放行业务知识', t => {
  const { store } = fixture(t),
    repo = new AgentRepository(store);
  const source = store.saveSource(
    { id: 'material', ontologyId: 'ops', title: '测试资料' },
    { source: { id: 'material' }, blocks: [{ id: 'one', text: fact.text }] }
  );
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: [source.id] });
  const proposal = {
    id: 'candidate',
    ontologyId: 'ops',
    runId: run.id,
    state: 'pending',
    records: [assignment, fact],
    baseHashes: {},
  };
  const review = { verdict: 'passed', proposalHashes: { candidate: proposalHash(proposal) } };
  repo.updateRun(run.id, { status: 'running' });
  repo.updateRun(run.id, { status: 'completed', qualityReview: review });
  assert.deepEqual(reviewWork(store.db, [proposal]).policyRechecks, [run.id]);
  assert.deepEqual(reviewWork(store.db, [proposal]).readyIds, []);
  repo.updateRun(run.id, { qualityReview: { ...review, directoryPolicy: directoryPolicyVersion } });
  assert.deepEqual(reviewWork(store.db, [proposal]).readyRecords.candidate, [fact.id]);
});

test('隔离重建保留指南业务与名册绑定的编号，清空已发布知识', t => {
  const { store, write } = fixture(t);
  const formerly =
    '人员身份由共享人员目录维护；组织、任职、职责和协作关系在本体知识中维护，注明依据和适用时间。参与相关工作的团队外组织或人员，按具体事项记录协作职责，归属待核实的部分保留待确认。';
  const guide = '## 已纳入业务\n[秋季展览运营](knowledge:business)\n\n## 工作范围\n' + formerly;
  write({
    action: 'upsert',
    record: {
      id: 'business',
      kind: 'concept',
      ontologyId: 'ops',
      name: '秋季展览运营',
      body: '核对[活动](knowledge:event)',
      fields: {},
    },
  });
  write({ action: 'upsert', record: { id: 'ops', body: guide } });
  const prior = frozenGuide(store, 'ops');
  write({ action: 'upsert', record: { id: 'ops', body: updateDirectoryGuide(guide) } });
  assert.equal(guideStillCurrent(store, 'ops', prior), true);
  assert.equal(guideStillCurrent(store, 'ops', { ...prior, businesses: [] }), false);
  write({ action: 'upsert', record: fact });
  store.organizationBooks = () => [{ ontologyObjectId: 'event', teamObjectIds: ['team'] }];
  write(
    { action: 'resetOntology', ontologyId: 'ops', confirmation: 'ops', reason: '测试重建' },
    { actor: 'human', resetAuthorized: true, backupId: 'fixture' }
  );
  const boot = store.bootstrap('ops');
  assert.equal(boot.claims.length, 0);
  assert.deepEqual(frozenGuide(store, 'ops').businesses, prior.businesses);
  assert.ok(boot.records.find(r => r.id === 'team'));
  assert.match(frozenGuide(store, 'ops').body, /人员管理维护公司岗位/);
  assert.deepEqual(
    boot.knowledgeTypes.map(t => t.key),
    ['fact', 'relation']
  );
});

test('只保留指南会清空链接目标和知识，外部名册只能按仍有效的范围读取', t => {
  const { store, write } = fixture(t);
  const book = {
    id: 'roster',
    type: 'project',
    ontologyId: 'ops',
    ontologyObjectId: 'event',
    sourceId: 'event-doc',
    teamObjectIds: ['team'],
  };
  const books = [book, { id: 'dept', name: '公司', type: 'company' }];
  store.data.state = { manifest: { organizationScopes: books } };
  const guide =
    '## 已纳入业务\n[秋季展览运营](knowledge:business)\n\n员工可查[活动届次](knowledge:event)。\n';
  write({
    action: 'batch',
    records: [
      {
        id: 'business',
        kind: 'concept',
        ontologyId: 'ops',
        name: '秋季展览运营',
        body: '核对[活动](knowledge:event)。',
        fields: {},
      },
      { id: 'other', kind: 'ontology', name: '其他业务' },
      { id: 'elsewhere', kind: 'concept', ontologyId: 'other', name: '其他业务的术语' },
      { ...fact },
    ],
  });
  write({
    action: 'upsert',
    record: {
      id: 'ops',
      body: guide,
      companyBookId: 'dept',
      overview: '[审核规则](knowledge:rule)',
    },
  });
  const material = store.saveSource(
    { id: 'glossary', ontologyId: 'ops', title: '缩写表' },
    { source: { id: 'glossary' }, blocks: [{ id: 'term', text: '词义' }] }
  );
  const repo = new AgentRepository(store),
    oldRun = repo.createRun({ ontologyId: 'ops', sourceIds: [material.id] });
  repo.updateRun(oldRun.id, { status: 'stopped', archivedAt: '2026-01-01T00:00:00Z' });
  const scope = () => store.directoryScope('ops');
  const discover = extra =>
    organizationBooksFor(books, { ...scope(), discoverActivities: true, ...extra }).map(b => b.id);
  assert.deepEqual(discover({ sourceIds: ['glossary'] }), ['roster', 'dept']);
  const reset = {
    action: 'resetOntology',
    mode: 'guide-only',
    ontologyId: 'ops',
    confirmation: 'ops',
    reason: '重新建设，从词义开始',
  };
  const authorized = { actor: 'human', resetAuthorized: true, backupId: 'fixture' };
  assert.throws(() => write({ ...reset, mode: 'unknown' }, authorized), /重置范围/);
  const receipt = write(reset, authorized);
  const ont = store.snapshot.records.find(r => r.id === 'ops');
  assert.deepEqual(receipt.retainedObjectIds, []);
  assert.equal(store.readContext('ops', { section: 'entities' }).items.length, 0);
  assert.equal(store.readContext('ops', { section: 'claims' }).items.length, 0);
  assert.equal(ont.body, '## 已纳入业务\n秋季展览运营\n\n员工可查活动届次。\n');
  assert.equal(ont.overview, '');
  assert.deepEqual(ont.guideRefs, []);
  assert.deepEqual(frozenGuide(store, 'ops').businesses, []);
  assert.equal(ont.companyBookId, undefined);
  assert.deepEqual(store.sources('ops'), []);
  assert.equal(store.getSource('glossary').snapshotId, material.snapshotId);
  assert.equal(repo.getRun(oldRun.id).archivedAt, '2026-01-01T00:00:00Z');
  assert.ok(store.snapshot.records.some(r => r.id === 'elsewhere'));
  assert.equal(book.ontologyObjectId, 'event');
  assert.deepEqual(discover({ sourceIds: ['glossary'] }), []);
  assert.deepEqual(discover({ sourceIds: ['event-doc'] }), ['roster']);
  assert.equal(store.organizationBooks('ops').find(b => b.id === 'roster').ontologyObjectId, null);
});
