import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { effectiveClaims, boundedPage } from '../../src/workbench/knowledge/knowledge-model.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { canonical, sha } from '../../src/workbench/knowledge/store.mjs';
import { buildKnowledgeGraph } from '../../public/ontology/knowledge-graph.mjs';

const ontology = {
  id: 'ops',
  kind: 'ontology',
  name: '测试业务',
  body: '用途、范围、问题与维护约定',
};

test('review rejects a revised proposal at the same publication and retains the human decision reason', t => {
  const { store, command, claim, agent } = setup(t);
  command({ action: 'upsert', record: claim('review-target') });
  const proposed = command(
    { action: 'upsert', record: claim('review-target', { text: '更新的建议表述' }) },
    agent
  );
  const prior = store.bootstrap('ops').proposals.find(p => p.id === proposed.proposalIds[0]);
  command({
    action: 'amendProposal',
    proposalId: prior.id,
    expectedHash: prior.expectedHash,
    reason: '核对表述',
    records: prior.records.map(r => ({ id: r.id, name: r.name, text: '经人工修订的建议' })),
  });
  assert.throws(
    () =>
      command({
        action: 'review',
        proposalId: prior.id,
        expectedHash: prior.expectedHash,
        decision: 'accepted',
      }),
    /建议已修订/
  );
  const current = store.bootstrap('ops').proposals.find(p => p.id === prior.id);
  command({
    action: 'review',
    proposalId: prior.id,
    expectedHash: current.expectedHash,
    decision: 'dismissed',
    reason: '暂不采纳，保留原口径',
  });
  const result = store.bootstrap('ops').proposals.find(p => p.id === prior.id);
  assert.equal(result.review.reason, '暂不采纳，保留原口径');
  assert.equal(result.state, 'dismissed');
  assert.notEqual(
    store.snapshot.records.find(r => r.id === 'review-target').text,
    '经人工修订的建议'
  );
});
function setup(t, ontologyId = 'ops') {
  const root = mkdtempSync(join(tmpdir(), 'luli-knowledge-')),
    store = new KnowledgeStore(root);
  t.after(() => store.close());
  const command = (input, context) =>
    store.mutate(
      { operationId: randomUUID(), expectedGeneration: store.publication().generation, ...input },
      context
    );
  command({ action: 'upsert', record: { ...ontology, id: ontologyId } });
  const source = store.saveSource(
    { id: 'source', ontologyId, title: '原始规则' },
    {
      source: { id: 'source' },
      original: { text: '规则原始文本' },
      blocks: [
        {
          id: 'block',
          type: 'paragraph',
          text: '甲团队在 2026 年负责价格规则。新规则从 2027 年开始适用。',
          heading: '职责与时间',
        },
      ],
    }
  );
  const evidence = [
    {
      sourceId: source.id,
      snapshotId: source.snapshotId,
      blockId: 'block',
      quote: '甲团队在 2026 年负责价格规则。',
    },
  ];
  const repo = new AgentRepository(store);
  repo.read('run', source.id, source.snapshotId, 'block', ['block']);
  const entity = (id, kind = 'concept') => ({
    id,
    kind,
    name: id,
    ontologyId,
    fields: {},
    evidence,
  });
  const claim = (id, extra = {}) => ({
    id,
    kind: 'claim',
    name: id,
    ontologyId,
    objectId: 'topic',
    text: '甲团队负责价格规则',
    evidence,
    ...extra,
  });
  command({ action: 'upsert', record: entity('topic') });
  return {
    root,
    store,
    command,
    source,
    evidence,
    repo,
    entity,
    claim,
    agent: { actor: 'agent', runId: 'run' },
  };
}

test('agent policy separates unrelated safe facts from assignments and protects the human guide', t => {
  const { store, command, entity, claim, agent, evidence } = setup(t, 'legacy');
  command({
    action: 'batch',
    records: [
      entity('unit', 'orgUnit'),
      entity('role', 'role'),
      { ...entity('person', 'person'), ontologyId: undefined, ontologyIds: ['legacy'] },
    ],
  });
  const result = command(
    {
      action: 'batch',
      records: [
        claim('fact'),
        claim('assignment', {
          claimType: 'assignment',
          personId: 'person',
          roleId: 'role',
          orgUnitId: 'unit',
        }),
      ],
    },
    agent
  );
  assert.deepEqual(result.adoptedIds, ['fact']);
  assert.equal(result.proposalIds.length, 1);
  assert.equal(
    store.snapshot.records.some(record => record.id === 'assignment'),
    false
  );
  const guide = command(
    { action: 'upsert', record: { ...ontology, id: 'legacy', body: 'Agent 改写的指南', evidence } },
    agent
  );
  assert.equal(guide.proposalIds.length, 1);
  assert.equal(store.snapshot.records.find(record => record.id === 'legacy').body, ontology.body);
});

test('contributors cannot change authoritative conflict state; manager verification quarantines only the two claims', t => {
  const { store, command, claim, agent } = setup(t);
  command({
    action: 'batch',
    records: [claim('original'), claim('unrelated', { text: '独立事项继续' })],
  });
  store.submitContribution({
    operationId: 'conflict-1',
    ontologyId: 'ops',
    kind: 'conflict',
    targetId: 'original',
    summary: '外部说法不同',
  });
  assert.equal(store.snapshot.records.find(record => record.id === 'original').state, 'adopted');
  const result = command(
    {
      action: 'verifyConflict',
      contributionId: 'conflict-1',
      alternative: claim('alternative', { text: '乙团队负责价格规则' }),
      reason: '双方适用时间与范围相同，责任方无法解释',
      outcome: 'needs_review',
    },
    agent
  );
  assert.deepEqual(
    store.summary('ops').groups.flatMap(group => group.paragraphs.map(item => item.claimId)),
    ['unrelated']
  );
  assert.equal(store.summary('ops').pending.length, 2);
  assert.throws(
    () =>
      command(
        {
          action: 'resolveConflict',
          proposalId: result.proposalId,
          choice: 'original',
          reason: '核实职责',
        },
        agent
      ),
    /用户裁决/
  );
  command({
    action: 'resolveConflict',
    proposalId: result.proposalId,
    choice: 'original',
    reason: '已与业务负责人重新核实',
  });
  const resolved = store.snapshot.records.find(record => record.id === 'original');
  assert.equal(resolved.state, 'adopted');
  assert.equal(resolved.resolution.reason, '已与业务负责人重新核实');
  assert.equal('confirmedAt' in resolved, false);
  assert.equal(
    store.snapshot.records.find(record => record.id === 'alternative').state,
    'withdrawn'
  );
  assert.equal(store.contributions('ops')[0].state, 'resolved');
});

test('future replacements do not suppress current rules; unknown times stay explicit', t => {
  const { store, command, claim } = setup(t);
  command({
    action: 'batch',
    records: [
      claim('old'),
      claim('future', { validFrom: '2027-01-01', timeZone: 'Asia/Shanghai', supersedes: ['old'] }),
    ],
  });
  let claims = effectiveClaims(store.snapshot.records, {
    ontologyId: 'ops',
    now: new Date('2026-11-03T00:00:00Z'),
  });
  assert.deepEqual(
    claims.map(item => item.id),
    ['old']
  );
  assert.equal(claims[0].applicability.status, 'unspecified');
  claims = effectiveClaims(store.snapshot.records, {
    ontologyId: 'ops',
    now: new Date('2027-01-02T00:00:00Z'),
  });
  assert.deepEqual(
    claims.map(item => item.id),
    ['future']
  );
  assert.throws(
    () => command({ action: 'upsert', record: claim('invalid', { validFrom: '2026-02-30' }) }),
    /真实/
  );
});

test('source checks reanchor evidence and failed reads preserve the last successful check', async t => {
  const { store, command, claim, source, root } = setup(t);
  command({ action: 'upsert', record: claim('fact') });
  const snapshot = structuredClone(store.readSnapshot(source.snapshotId));
  snapshot.blocks[0].id = 'reparsed-block';
  snapshot.parserVersion = 'reparsed-test';
  store.saveSource(source, snapshot);
  const result = store.checkSource(source.id);
  assert.deepEqual(
    result.updatedIds,
    ['fact', 'topic'].sort().sort((a, b) => a.localeCompare(b))
  ); // publication records are ID-sorted
  assert.deepEqual(
    store.recordDetail('fact').record.evidence.map(e => e.blockId),
    ['block', 'reparsed-block']
  );
  assert.equal(
    store.checkSource(source.id).updatedIds.length,
    0,
    'rechecking is idempotent for citations'
  );
  const lastCheckedAt = store.getSource(source.id).lastCheckedAt;
  const service = new SourceService(store, {
    codeRoot: root,
    runner: async () => {
      throw Error('不可访问');
    },
  });
  store.saveSource({
    ...store.getSource(source.id),
    url: 'https://example.larkoffice.com/docx/test',
  });
  await assert.rejects(service.refresh(source.id), /不可访问/);
  assert.equal(store.getSource(source.id).lastCheckedAt, lastCheckedAt);
  assert.ok(store.getSource(source.id).lastAttemptAt);
  assert.throws(() => store.checkSource(source.id), /读取失败/);
});

test('current knowledge has no fact recheck, including records published by older versions', t => {
  const { store, command, claim } = setup(t);
  command({ action: 'upsert', record: claim('fact') });
  const legacy = {
    confirmedAt: '2025-01-01',
    confirmedBy: 'human',
    confirmation: { reason: '旧记录' },
    confirmationHistory: [],
    verification: { state: 'confirmed' },
  };
  store.publish(
    store.snapshot.records.map(r => (r.id === 'fact' ? { ...r, ...legacy } : r)),
    { action: 'legacy-fixture', recordId: 'fact', actor: 'system' }
  );
  const boot = store.bootstrap('ops'),
    detail = store.recordDetail('fact').record;
  const paragraph = store
    .summary('ops')
    .groups.flatMap(g => g.paragraphs)
    .find(p => p.claimId === 'fact');
  for (const item of [
    boot.records.find(r => r.id === 'fact'),
    boot.claims.find(r => r.id === 'fact'),
    detail,
    store.readContext('ops', { section: 'claims' }).items[0],
    paragraph,
  ]) {
    assert.ok(item);
    for (const key of Object.keys(legacy)) assert.equal(key in item, false, key);
  }
  assert.equal(detail.usable, true);
  const generation = store.publication().generation;
  assert.throws(() => command({ action: 'confirm', recordId: 'fact' }), /知识复核已取消/);
  assert.equal(store.publication().generation, generation);
  command({ action: 'upsert', record: { id: 'fact', text: '新的不同规则' } });
  const current = store.snapshot.records.find(record => record.id === 'fact');
  for (const key of Object.keys(legacy)) assert.equal(key in current, false, key);
  assert.ok(
    store.history('fact').some(version => version.record.confirmedAt === legacy.confirmedAt)
  );
});

test('opening a legacy library retires only the scheduled recheck and its pending event', t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-legacy-reminder-'));
  let store = new KnowledgeStore(root);
  const scheduled = 'recheck-' + 'b'.repeat(32),
    external = 'recheck-' + 'a'.repeat(32),
    regular = 'source-change';
  try {
    store.mutate({
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: ontology,
    });
    for (const [id, author] of [
      [scheduled, '定期维护'],
      [external, '业务人员'],
      [regular, '来源维护'],
    ]) {
      store.submitContribution({
        operationId: id,
        kind: 'information',
        ontologyId: 'ops',
        summary: '原有待办',
        submittedBy: author,
      });
    }
  } finally {
    store.close();
  }
  store = new KnowledgeStore(root);
  t.after(() => store.close());
  const items = store.contributions('ops');
  for (const id of [scheduled, external, regular]) {
    assert.equal(
      items.find(item => item.id === id).state,
      id === scheduled ? 'archived' : 'pending'
    );
    assert.equal(
      store.db.prepare('SELECT state FROM agent_events WHERE id=?').get('contribution-' + id).state,
      id === scheduled ? 'handled' : 'pending'
    );
  }
  assert.deepEqual(
    new Set(store.readContext('ops', { section: 'inbox' }).items.map(item => item.id)),
    new Set([external, regular])
  );
});

test('generic schema fields drive validation and cannot be automatically activated by an agent', t => {
  const { store, command, agent, evidence } = setup(t);
  const type = {
    id: 'type-tool',
    kind: 'type',
    typeKey: 'tool',
    name: '业务工具',
    body: '工具登记',
    lifecycle: 'experimental',
    fields: [{ key: 'url', label: '地址', type: 'text', required: true }],
    relations: [],
  };
  const object = {
    id: 'tool-1',
    kind: 'tool',
    name: '入口',
    ontologyId: 'ops',
    fields: { url: 'https://example.invalid' },
    evidence,
  };
  const result = command({ action: 'batch', ontologyId: 'ops', records: [type, object] }, agent);
  assert.equal(result.adoptedIds.length, 0);
  assert.equal(result.proposalIds.length, 1);
  command({ action: 'review', proposalId: result.proposalIds[0], decision: 'accepted' });
  assert.equal(
    store.snapshot.records.find(record => record.id === 'tool-1').fields.url,
    object.fields.url
  );
  assert.throws(
    () => command({ action: 'upsert', record: { ...object, id: 'tool-2', fields: {} } }),
    /地址/
  );
});

test('stale proposal cannot overwrite a later human change and duplicate operations remain idempotent', t => {
  const { store, command, claim, agent } = setup(t);
  command({ action: 'upsert', record: claim('fact') });
  const result = command(
    { action: 'upsert', record: claim('fact', { text: '建议的新含义' }) },
    agent
  );
  command({ action: 'upsert', record: claim('fact', { text: '人工更新' }) });
  assert.throws(
    () => command({ action: 'review', proposalId: result.proposalIds[0], decision: 'accepted' }),
    /已修改/
  );
  const input = {
    action: 'upsert',
    record: claim('idempotent'),
    operationId: 'op-same',
    expectedGeneration: store.publication().generation,
  };
  assert.deepEqual(store.mutate(input), store.mutate(input));
  assert.throws(() => store.mutate({ ...input, record: claim('different') }), /不同请求/);
});

test('appending a referenced project index keeps pending review open, while real scope changes still block it', t => {
  const { store, command, claim, source } = setup(t);
  command({
    action: 'upsert',
    record: {
      id: 'project',
      kind: 'project',
      ontologyId: 'ops',
      name: '一次活动',
      body: 'US 活动范围',
      sourceIds: [source.id],
    },
  });
  const queue = record => command({ action: 'upsert', record, forceReview: true }).proposalIds[0];
  const projectFact = id => claim(id, { projectId: 'project' });
  const ready = queue(projectFact('ready'));
  const blockedBySource = queue(projectFact('source-version'));
  const editProject = queue({ id: 'project', body: '扩大项目范围' });
  const extra = store.saveSource(
    { id: 'extra', ontologyId: 'ops', title: '新增资料' },
    { source: { id: 'extra' }, blocks: [{ id: 'extra-block', text: '补充项目资料。' }] }
  );
  command({
    action: 'upsert',
    record: {
      id: 'project',
      objectIds: ['topic'],
      sourceIds: [source.id, extra.id],
      evidence: [
        {
          sourceId: extra.id,
          snapshotId: extra.snapshotId,
          blockId: 'extra-block',
          quote: '补充项目资料。',
        },
      ],
    },
  });
  const proposal = id => store.bootstrap('ops').proposals.find(item => item.id === id);
  const accept = proposalId => command({ action: 'review', proposalId, decision: 'accepted' });
  assert.deepEqual(proposal(ready).changedReferences, []);
  assert.equal(proposal(ready).state, 'pending');
  assert.deepEqual(proposal(editProject).changedReferences, [{ id: 'project', name: '一次活动' }]);
  assert.throws(() => accept(editProject), /一次活动.*已修改/);
  assert.deepEqual(accept(ready).adoptedIds, ['ready']);

  store.saveSource(source, {
    source: { id: source.id },
    blocks: [{ id: 'block', text: '职责资料已经修订。' }],
  });
  assert.equal(proposal(blockedBySource).targetChanged, true);
  assert.throws(() => accept(blockedBySource), /已修改/);

  const updatedSource = store.getSource(source.id);
  const scopeWithCurrentEvidence = queue(
    claim('scope-current', {
      projectId: 'project',
      evidence: [
        {
          sourceId: source.id,
          snapshotId: updatedSource.snapshotId,
          blockId: 'block',
          quote: '职责资料已经修订。',
        },
      ],
    })
  );
  command({ action: 'upsert', record: { id: 'project', body: '适用范围改为另一市场' } });
  assert.deepEqual(proposal(scopeWithCurrentEvidence).changedReferences, [
    { id: 'project', name: '一次活动' },
  ]);
  assert.throws(() => accept(scopeWithCurrentEvidence), /已修改/);
});

test('project claims stay separate and their promotion retains the original project evidence', t => {
  const { store, command, claim } = setup(t);
  command({
    action: 'upsert',
    record: {
      id: 'project',
      kind: 'project',
      ontologyId: 'ops',
      name: '一次活动',
      body: '目标与范围',
    },
  });
  command({ action: 'upsert', record: claim('project-fact', { projectId: 'project' }) });
  assert.equal(store.summary('ops').count, 0);
  assert.equal(store.summary('ops', { projectId: 'project' }).count, 1);
  command({
    action: 'promote',
    recordId: 'project-fact',
    record: { id: 'reusable', text: '可长期适用的规则' },
    reason: '人工核对适用于长期流程',
  });
  assert.equal(store.summary('ops').count, 1);
  assert.equal(
    store.snapshot.records.find(record => record.id === 'reusable').promotionOf,
    'project-fact'
  );
  command({ action: 'upsert', record: { id: 'project', status: 'archived' } });
  assert.equal(store.summary('ops', { projectId: 'project' }).count, 1);
});

test('whole serialized read results are bounded, and rebuilt indices retain the typed records', t => {
  const { store, command, claim, root } = setup(t);
  command({ action: 'upsert', record: claim('fact') });
  const page = boundedPage(
    Array.from({ length: 80 }, (_, id) => ({ id, text: '中文'.repeat(1000) })),
    { maxBytes: 12000, wrapper: { metadata: 'x'.repeat(500) } }
  );
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 12000);
  assert.equal(page.items.length, 1);
  assert.equal(page.nextOffset, 1);
  const publication = store.publication();
  writeFileSync(join(root, 'derived', `${publication.indexId}.json`), 'broken');
  const data = store.loadPublished();
  assert.equal(data.records.find(record => record.id === 'fact').text, '甲团队负责价格规则');
});

test('source appearances create an unverified roster without merging names or asserting assignments', t => {
  const { store } = setup(t);
  const snapshot = {
    source: { id: 'roster' },
    blocks: [],
    people: [
      { openId: 'ou_rosterA', aliases: ['同名同学'] },
      { openId: 'ou_rosterB', aliases: ['同名同学'] },
    ],
  };
  const saved = store.saveSource(
    { id: 'roster', ontologyId: 'ops', title: '人员出现记录' },
    snapshot
  );
  const people = store.snapshot.records.filter(record => record.kind === 'person');
  assert.equal(people.length, 2);
  assert.ok(people.every(person => person.identityStatus === 'unverified'));
  assert.equal(
    store.snapshot.records.filter(record => record.claimType === 'assignment').length,
    0
  );
  const generation = store.publication().generation;
  store.saveSource(saved, snapshot);
  assert.equal(store.publication().generation, generation);
});

test('an unchanged quote with a changed condition in the same source block is not auto-confirmed or reanchored', t => {
  const { store, command, source, claim } = setup(t);
  command({ action: 'upsert', record: claim('fact') });
  const revised = structuredClone(store.readSnapshot(source.snapshotId));
  revised.original = { text: 'changed' };
  revised.blocks[0].text += ' 此条规则仅用于特定临时项目。';
  store.saveSource(source, revised);
  const checked = store.checkSource(source.id);
  assert.ok(checked.needsReview > 0);
  assert.deepEqual(checked.updatedIds, []);
  assert.ok(store.contributions('ops').length > 0);
  assert.equal(store.snapshot.records.find(record => record.id === 'fact').state, 'adopted');
});

test('identity verification is human-only and identity edits require verification again', t => {
  const { store, command, entity, agent } = setup(t);
  command({
    action: 'upsert',
    record: { ...entity('person', 'person'), ontologyId: undefined, ontologyIds: ['ops'] },
  });
  assert.throws(
    () => command({ action: 'verifyIdentity', recordId: 'person', reason: '姓名相同' }, agent),
    /用户确认/
  );
  command({ action: 'verifyIdentity', recordId: 'person', reason: '用户已对照原始身份资料核实' });
  let person = store.snapshot.records.find(record => record.id === 'person');
  assert.equal(person.identityStatus, 'confirmed');
  assert.ok(person.identityVerification.reason);
  command({ action: 'upsert', record: { id: 'person', name: '另一个身份名称' } });
  person = store.snapshot.records.find(record => record.id === 'person');
  assert.equal(person.identityStatus, 'unverified');
  assert.equal(person.identityVerification, undefined);
});

test('replacement cycles cannot make every current rule disappear', t => {
  const { command, claim } = setup(t);
  command({ action: 'batch', records: [claim('old'), claim('new', { supersedes: ['old'] })] });
  assert.throws(
    () => command({ action: 'upsert', record: { id: 'old', supersedes: ['new'] } }),
    /循环/
  );
});

test('explained historical changes retain both facts and select the currently applicable rule', t => {
  const { store, command, claim, agent } = setup(t);
  command({
    action: 'upsert',
    record: claim('historical', { validTo: '2026-10-31', timeZone: 'Asia/Shanghai' }),
  });
  store.submitContribution({
    operationId: 'historical-suggestion',
    ontologyId: 'ops',
    kind: 'conflict',
    targetId: 'historical',
    summary: '日期不同的新规则',
  });
  const result = command(
    {
      action: 'verifyConflict',
      contributionId: 'historical-suggestion',
      alternative: claim('current', {
        text: '新规则',
        validFrom: '2026-11-01',
        timeZone: 'Asia/Shanghai',
      }),
      outcome: 'historical_change',
      reason: '双方适用日期明确且不重叠',
    },
    agent
  );
  assert.deepEqual(result.adoptedIds, ['current']);
  assert.equal(store.snapshot.records.find(record => record.id === 'historical').state, 'adopted');
  assert.deepEqual(
    effectiveClaims(store.snapshot.records, {
      ontologyId: 'ops',
      now: new Date('2026-11-03T04:00:00Z'),
    }).map(claim => claim.id),
    ['current']
  );
});

test('fact subjects reject system records through human, agent, review and restore paths', t => {
  const { store, command, claim, agent } = setup(t);
  command({
    action: 'upsert',
    record: { id: 'workspace', kind: 'project', ontologyId: 'ops', name: '活动工作区', body: '' },
  });
  command({ action: 'upsert', record: claim('valid') });
  for (const objectId of ['workspace', 'ops', 'type-concept', 'valid', 'missing']) {
    assert.throws(
      () => command({ action: 'upsert', record: claim('bad', { objectId }) }),
      /业务对象/
    );
    assert.throws(
      () => command({ action: 'upsert', record: claim('bad', { objectId }) }, agent),
      /业务对象/
    );
  }
  // Model the exact persisted legacy draft which predated the new validation.
  const draft = store.proposal(
    [
      {
        ...store.snapshot.records.find(r => r.id === 'valid'),
        id: 'legacy',
        objectId: 'workspace',
      },
    ],
    { ontologyId: 'ops' },
    ['旧版导入']
  );
  store.insertProposal(draft);
  assert.throws(
    () => command({ action: 'review', proposalId: draft.id, decision: 'accepted' }),
    /业务对象/
  );
  const previous = store.snapshot.records.find(r => r.id === 'valid');
  store.publish(
    store.snapshot.records.map(r => (r.id === 'valid' ? { ...r, objectId: 'workspace' } : r)),
    { action: 'legacy-test', actor: 'system' }
  );
  const legacyCommit = store.publication().commitId;
  command({ action: 'upsert', record: previous });
  assert.throws(
    () => command({ action: 'restore', recordId: 'valid', commitId: legacyCommit }),
    /业务对象/
  );
});

test('project removal preserves facts, sources, scope, graph and independent object lookup', t => {
  const { store, command, claim, entity, evidence, source, agent } = setup(t);
  command({
    action: 'batch',
    records: [
      entity('other'),
      {
        id: 'workspace',
        kind: 'project',
        ontologyId: 'ops',
        name: '活动项目',
        body: '工作范围',
        sourceIds: [source.id],
        objectIds: ['topic'],
      },
      {
        id: 'workspace2',
        kind: 'project',
        ontologyId: 'ops',
        name: '研究项目',
        body: '研究',
        objectIds: ['topic'],
      },
    ],
  });
  command({
    action: 'batch',
    records: [
      claim('current', { projectId: 'workspace' }),
      claim('history', {
        projectId: 'workspace2',
        scope: { label: '2025 年历史参考' },
        timeText: '2025 年历史结果',
      }),
      claim('link', {
        claimType: 'relation',
        objectId: undefined,
        projectId: 'workspace',
        fromId: 'topic',
        toId: 'other',
        relationType: 'related',
      }),
    ],
  });
  const before = store.snapshot.records.filter(r => r.kind === 'claim'),
    raw = store.readSnapshot(source.snapshotId);
  const graph = () =>
    buildKnowledgeGraph(store.bootstrap('ops').records, store.bootstrap('ops').claims);
  const edges = graph().edges.map(e => e.id);
  assert.deepEqual(
    new Set(
      store.readContext('ops', { section: 'claims', objectId: 'topic' }).items.map(r => r.id)
    ),
    new Set(['current', 'history', 'link'])
  );
  assert.equal(store.recordDetail('topic').summary.count, 3);
  assert.equal(store.objectContext('topic').projects.length, 2);
  command({ action: 'upsert', record: { id: 'workspace', status: 'archived' } });
  assert.deepEqual(
    store.snapshot.records.filter(r => r.kind === 'claim'),
    before
  );
  assert.throws(
    () => command({ action: 'deleteProject', recordId: 'workspace', reason: '取消工作区' }, agent),
    /用户操作/
  );
  assert.throws(
    () => command({ action: 'upsert', record: { id: 'workspace', status: 'deleted' } }),
    /删除或恢复入口/
  );
  command({ action: 'deleteProject', recordId: 'workspace', reason: '用户删除工作入口' });
  assert.deepEqual(
    store.snapshot.records.filter(r => r.kind === 'claim'),
    before
  );
  assert.deepEqual(store.readSnapshot(source.snapshotId), raw);
  assert.equal(store.snapshot.records.find(r => r.id === 'current').projectId, 'workspace');
  assert.deepEqual(
    graph().edges.map(e => e.id),
    edges
  );
  assert.equal(store.readContext('ops', { section: 'claims', objectId: 'topic' }).total, 3);
  assert.equal(store.readContext('ops', { section: 'projects' }).total, 1);
  assert.equal(
    store
      .readContext('ops', { section: 'projects', objectId: 'topic' })
      .items.find(p => p.id === 'workspace').openable,
    false
  );
  assert.throws(
    () => command({ action: 'upsert', record: claim('new', { projectId: 'workspace' }) }),
    /已删除/
  );
  command({ action: 'upsert', record: { id: 'current', name: '改名但保持原归属' } });
  assert.deepEqual(store.snapshot.records.find(r => r.id === 'current').evidence, evidence);
  assert.throws(
    () => command({ action: 'upsert', record: { id: 'workspace', status: 'active' } }),
    /删除或恢复入口/
  );
  command({ action: 'restoreProject', recordId: 'workspace', reason: '恢复查询入口' });
  assert.equal(
    store.objectContext('topic').projects.find(p => p.id === 'workspace').status,
    'archived'
  );
  assert.ok(store.history('workspace').some(v => v.record.status === 'deleted'));
});

test('pending legacy subject and naming amendments retain evidence, history and review protections', t => {
  const { store, command, claim, agent } = setup(t);
  const hash = r => (r ? sha(canonical(r)) : null);
  command({
    action: 'upsert',
    record: { id: 'workspace', kind: 'project', ontologyId: 'ops', name: '旧活动名', body: '项目' },
  });
  const original = store.normalize(
    claim('draft', { objectId: 'workspace', projectId: 'workspace' }),
    null,
    { actor: 'human' }
  );
  const draft = store.proposal([original], { ontologyId: 'ops' }, ['待确认']);
  store.insertProposal(draft);
  const patch = {
    action: 'amendProposal',
    proposalId: draft.id,
    expectedHash: hash(draft),
    reason: '核对原文，纠正活动对象与名称',
    reviewReason: '活动职责仍需核对',
    records: [{ id: 'draft', objectId: 'topic', name: '新活动名' }],
    referenceHashes: { topic: hash(store.snapshot.records.find(r => r.id === 'topic')) },
  };
  assert.throws(() => command(patch, agent), /用户操作/);
  assert.throws(
    () => command({ ...patch, records: [{ id: 'draft', state: 'adopted' }] }),
    /只能调整/
  );
  assert.throws(
    () => command({ ...patch, referenceHashes: { ...patch.referenceHashes, draft: null } }),
    /旧版本保护/
  );
  command(patch);
  const saved = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(draft.id).payload
  );
  assert.equal(store.bootstrap('ops').proposals.find(p => p.id === draft.id).state, 'pending');
  assert.equal(saved.reason, '活动职责仍需核对');
  assert.equal(saved.amendments[0].reviewReason, draft.reason);
  assert.equal(saved.records[0].objectId, 'topic');
  assert.equal(saved.records[0].projectId, 'workspace');
  assert.deepEqual(saved.records[0].evidence, original.evidence);
  assert.equal(saved.amendments[0].records[0].objectId, 'workspace');
  assert.throws(() => command(patch), /已变化/);
  command({ action: 'upsert', record: { id: 'topic', body: '后续更改' } });
  assert.throws(
    () => command({ action: 'review', proposalId: draft.id, decision: 'accepted' }),
    /已修改/
  );
  command({
    ...patch,
    expectedHash: hash(saved),
    referenceHashes: { topic: hash(store.snapshot.records.find(r => r.id === 'topic')) },
  });
  command({ action: 'review', proposalId: draft.id, decision: 'accepted' });
  assert.equal(store.snapshot.records.find(r => r.id === 'draft').objectId, 'topic');
});

test('explicit pending project reference refresh preserves an archive decision and guards scope changes', t => {
  const { store, command } = setup(t),
    hash = r => (r ? sha(canonical(r)) : null);
  command({
    action: 'upsert',
    record: {
      id: 'workspace',
      kind: 'project',
      ontologyId: 'ops',
      name: '活动项目',
      body: '原范围',
    },
  });
  const draftId = command({
    action: 'upsert',
    record: { id: 'workspace', status: 'archived' },
    forceReview: true,
  }).proposalIds[0];
  const raw = () =>
    JSON.parse(store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(draftId).payload);
  command({ action: 'upsert', record: { id: 'workspace', objectIds: ['topic'] } });
  const refresh = () =>
    command({
      action: 'amendProposal',
      proposalId: draftId,
      expectedHash: hash(raw()),
      records: [{ id: 'workspace' }],
      reason: '保留已核对的活动关联，归档建议继续待确认',
      projectReferenceHashes: {
        workspace: hash(store.snapshot.records.find(r => r.id === 'workspace')),
      },
      referenceHashes: { topic: hash(store.snapshot.records.find(r => r.id === 'topic')) },
    });
  refresh();
  assert.equal(raw().records[0].status, 'archived');
  assert.deepEqual(raw().records[0].objectIds, ['topic']);
  assert.deepEqual(raw().amendments[0].records[0].objectIds, []);
  assert.equal(store.bootstrap('ops').proposals.find(p => p.id === draftId).targetChanged, false);
  assert.equal(store.snapshot.records.find(r => r.id === 'workspace').status, 'active');
  command({ action: 'upsert', record: { id: 'workspace', body: '另一市场范围' } });
  assert.throws(refresh, /范围.*变化/);
  assert.throws(
    () => command({ action: 'review', proposalId: draftId, decision: 'accepted' }),
    /已修改/
  );
});
