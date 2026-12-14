import { overviewInventory } from '../../src/workbench/knowledge/overview-questions.mjs';
import {
  findTopics,
  matchingTopicIds,
  topicSections,
} from '../../public/ontology/overview-catalog.mjs';
import { publishedTopicCatalog } from '../../src/workbench/knowledge/published-topic-catalog.mjs';
import { topicReviewQueue } from '../../src/workbench/knowledge/overview-topic-review.mjs';
import { assessedClaims } from '../../src/workbench/knowledge/ontology-governance.mjs';
import {
  topicAuditHash,
  priorTopics,
  checkTopicCoverage,
  saveTopics,
} from '../../src/workbench/knowledge/overview-topics.mjs';
import { answerGroup } from '../../src/workbench/knowledge/review-questions.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository, DEFAULT_AGENT } from '../../src/workbench/agents/agent-store.mjs';
import { modelForRun } from '../../src/workbench/agents/agent-models.mjs';
import {
  closedSelection,
  validateTargets,
  recordReviewProofs,
  approvedRecords,
  trackRepairIssues,
  reviewOutcome,
  mergeReviewedRecord,
  changedReviewEvidence,
  withSavedProofs,
  atReviewCheckpoint,
  reviewProgress,
  displayRunPhase,
  publishedRunChanges,
  reusableCheckedRecords,
  proposalHash,
} from '../../src/workbench/agents/agent-review-flow.mjs';
import { candidatePacket } from '../../src/workbench/agents/agent-review-packet.mjs';
import { reviewToolsFor, reviewGapPage } from '../../src/workbench/agents/agent-reviewer.mjs';
import {
  KnowledgeAgent,
  KNOWLEDGE_TOOLS,
  decisionVersions,
} from '../../src/workbench/agents/knowledge-agent.mjs';
import { directoryPolicyVersion } from '../../src/people/organization-scope.mjs';
import { ReviewedPublication } from '../../src/workbench/knowledge/reviewed-publication.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { validateReview, taskContract } from '../../src/workbench/agents/agent-contracts.mjs';
import { sha, canonical } from '../../src/shared/storage-utils.mjs';
const codeRoot = fileURLToPath(new URL('../..', import.meta.url));
function setup(t) {
  const store = new KnowledgeStore(mkdtempSync(join(tmpdir(), 'luli-manual-'))),
    repo = new AgentRepository(store);
  t.after(() => store.close());
  const command = (input, actor = { actor: 'human' }) =>
    store.mutate(
      { operationId: randomUUID(), expectedGeneration: store.publication().generation, ...input },
      actor
    );
  command({
    action: 'upsert',
    record: { id: 'ops', kind: 'ontology', name: '业务', body: '方法', constructionMode: 'manual' },
  });
  const source = store.saveSource(
    { id: 'doc', ontologyId: 'ops', title: '资料' },
    {
      source: { id: 'doc' },
      blocks: [{ id: 'b', text: '活动范围为美国，时间为十一月。', type: 'paragraph' }],
      people: [],
      media: [],
    }
  );
  const evidence = [
    {
      sourceId: 'doc',
      snapshotId: source.snapshotId,
      blockId: 'b',
      quote: '活动范围为美国，时间为十一月。',
    },
  ];
  const topic = {
    id: 'topic',
    kind: 'concept',
    ontologyId: 'ops',
    name: '活动',
    fields: {},
    evidence,
  };
  return { store, repo, command, source, evidence, topic };
}
test('manual scope is explicit, empty never means all, and default scheduling is off', t => {
  const { store, repo, command } = setup(t);
  assert.equal(DEFAULT_AGENT.triggers.daily, false);
  assert.throws(() => repo.createRun({ ontologyId: 'ops' }), /显式选择/);
  command({ action: 'setOntologySources', ontologyId: 'ops', sourceIds: [] });
  assert.deepEqual(store.ontologyContext('ops').selectedSources, []);
  assert.throws(() => repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] }), /未选入/);
  command({ action: 'setOntologySources', ontologyId: 'ops', sourceIds: ['doc'] });
  assert.throws(
    () => repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] }, { trigger: 'daily' }),
    /手动/
  );
  assert.equal(repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] }).contract.type, 'extract');
});
test('manual candidates stay unpublished, linked drafts consolidate, and independent review cannot silently be bypassed', t => {
  const { store, repo, command, source, evidence, topic } = setup(t),
    run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
  const agent = { actor: 'agent', runId: run.id };
  const first = command({ action: 'upsert', record: topic }, agent);
  assert.equal(first.adoptedIds.length, 0);
  const second = command(
    {
      action: 'upsert',
      record: {
        id: 'rule',
        kind: 'claim',
        ontologyId: 'ops',
        name: '范围',
        objectId: 'topic',
        text: '活动范围为美国，时间为十一月。',
        evidence,
      },
    },
    agent
  );
  assert.equal(
    store.snapshot.records.some(r => r.id === 'rule'),
    false
  );
  const pending = store.bootstrap('ops').proposals.filter(p => p.state === 'pending');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].records.length, 2);
  repo.updateRun(run.id, { status: 'running' });
  assert.throws(
    () => command({ action: 'review', proposalId: second.proposalIds[0], decision: 'accepted' }),
    /仍在执行/
  );
  repo.updateRun(run.id, {
    status: 'completed',
    qualityReview: {
      directoryPolicy: directoryPolicyVersion,
      verdict: 'passed',
      proposalHashes: {
        [pending[0].id]: sha(
          canonical({ records: pending[0].records, baseHashes: pending[0].baseHashes })
        ),
      },
    },
  });
  command({ action: 'review', proposalId: pending[0].id, decision: 'accepted' });
  assert.ok(store.snapshot.records.some(r => r.id === 'rule'));
  const proposed = command(
    {
      action: 'upsert',
      record: { ...store.snapshot.records.find(r => r.id === 'rule'), text: '不同业务口径' },
    },
    agent
  );
  const detail = store.recordDetail('rule').record;
  assert.equal(detail.usable, false);
  assert.equal(detail.answerPolicy, 'qualified');
  assert.equal(detail.pendingReview[0].id, proposed.proposalIds[0]);
  assert.equal(store.readContext('ops', { section: 'claims' }).items[0].usable, false);
  assert.equal(store.summary('ops').groups.length, 0);
  assert.throws(
    () =>
      command({
        action: 'review',
        proposalId: proposed.proposalIds[0],
        decision: 'accepted',
        reason: '我已核对',
      }),
    /尚未通过独立审查/
  );
});
test('reset preserves raw versions and system structure, archives runs, and blocks stale writes', async t => {
  const { store, repo, command, source, topic } = setup(t);
  command({ action: 'upsert', record: topic });
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  assert.throws(
    () =>
      command(
        { action: 'resetOntology', ontologyId: 'ops', confirmation: 'ops', reason: '重建' },
        { actor: 'human', resetAuthorized: true }
      ),
    /运行中/
  );
  repo.updateRun(run.id, { status: 'stopped' });
  assert.throws(
    () =>
      command({ action: 'resetOntology', ontologyId: 'ops', confirmation: 'ops', reason: '重建' }),
    /已备份/
  );
  const result = command(
    { action: 'resetOntology', ontologyId: 'ops', confirmation: 'ops', reason: '重建' },
    { actor: 'human', resetAuthorized: true, backupId: 'test-backup' }
  );
  assert.equal(result.removedRecords, 1);
  assert.equal(store.getSource('doc').snapshotId, source.snapshotId);
  assert.equal(store.readSnapshot(source.snapshotId).blocks[0].id, 'b');
  assert.equal(store.ontologyContext('ops').readiness, 'empty');
  assert.equal(store.sources('ops').length, 0);
  assert.equal(repo.listRuns().length, 0);
  assert.equal(repo.listRuns({ includeArchived: true }).length, 1);
  assert.throws(
    () => command({ action: 'upsert', record: topic }, { actor: 'agent', runId: run.id }),
    /旧任务/
  );
  assert.ok(store.snapshot.records.some(r => r.kind === 'type'));
  assert.match(
    store
      .readContext('ops', { section: 'guide' })
      .items.map(i => i.text || i.body || i.jsonFragment || '')
      .join(''),
    /.*/
  );
});
test('a manual execution hands candidates to the review stage before reporting completion', async t => {
  const { store, source, topic } = setup(t),
    sources = new SourceService(store, { codeRoot });
  let reviewerCalled = false;
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    executor: async ({ tool }) => {
      await tool('read_source', { sourceId: 'doc' });
      await tool('submit_changes', { records: [topic], reason: '原文明确' });
      return tool('finish', { summary: '候选待确认' });
    },
    reviewer: async (_agent, run) => {
      reviewerCalled = true;
      assert.equal(run.status, 'running');
      assert.equal(run.programChecks.coverage, 'passed');
      return { verdict: 'needs_human', summary: '需要核对实际业务时间' };
    },
  });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'], refresh: false });
  await agent.execute(run);
  assert.equal(reviewerCalled, true);
  assert.equal(agent.repo.getRun(run.id).status, 'partial');
  assert.equal(
    store.snapshot.records.some(r => r.id === topic.id),
    false
  );
});
test('review verdict must account for every criterion and cannot pass with unknown or blocking findings', () => {
  const contract = taskContract('overview'),
    checks = contract.criteria.map(criterion => ({
      criterion,
      status: 'passed',
      reason: '已核对',
    }));
  assert.equal(
    validateReview({ verdict: 'passed', summary: '通过', checks }, contract).verdict,
    'passed'
  );
  assert.throws(
    () => validateReview({ verdict: 'passed', summary: '通过', checks: checks.slice(1) }, contract),
    /逐项/
  );
  assert.throws(
    () =>
      validateReview(
        {
          verdict: 'passed',
          summary: '通过',
          checks: checks.map((c, i) => (i ? c : { ...c, status: 'uncertain' })),
        },
        contract
      ),
    /不能判定通过/
  );
  assert.throws(
    () =>
      validateReview(
        {
          verdict: 'passed',
          summary: '通过',
          checks,
          findings: [{ severity: 'blocking', description: '依据不足' }],
        },
        contract
      ),
    /不能通过/
  );
});

test('reviewer dynamic tools use one canonical format and expose no publishing capability', () => {
  const read = KNOWLEDGE_TOOLS.filter(t =>
    [
      'read_context',
      'get_record',
      'read_source',
      'read_image',
      'read_images',
      'read_roster',
    ].includes(t.name)
  );
  const tools = reviewToolsFor(read);
  assert.ok(tools.every(t => t.type === 'function' && t.deferLoading === false));
  assert.deepEqual(
    tools.filter(t => !read.some(r => r.name === t.name)).map(t => t.name),
    [
      'read_candidates',
      'read_cited_block',
      'read_coverage_gaps',
      'record_checks',
      'remaining_evidence',
      'read_cited_images',
      'submit_review',
    ]
  );
});

test('reviewers can read every saved coverage gap, including long notes and original message locations', () => {
  const gaps = [
    {
      sourceId: 'chat',
      snapshotId: 'v2',
      blockId: 'message-first',
      description: '缺少冻结配图。'.repeat(1100),
    },
    {
      sourceId: 'chat',
      snapshotId: 'v2',
      blockId: 'message-last',
      description: '原图已核对，当前快照未登记。',
    },
  ];
  const first = reviewGapPage(gaps),
    last = reviewGapPage(gaps, first.nextOffset);
  assert.equal(first.total, gaps.length);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(JSON.parse(first.jsonFragment + last.jsonFragment), gaps);
  assert.deepEqual(JSON.parse(reviewGapPage().jsonFragment), []);
});

test('a local repair retains its prior version and only independently approved records can be published', t => {
  const { store, repo, source, evidence, topic, command } = setup(t);
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
  const sample = id => ({
    id,
    kind: 'claim',
    ontologyId: 'ops',
    name: id,
    objectId: topic.id,
    text: '活动范围为美国',
    evidence,
  });
  const created = command(
    { action: 'batch', records: [topic, sample('a'), sample('b')], reason: '初次试跑' },
    { actor: 'agent', runId: run.id }
  );
  const id = created.proposalIds[0],
    draft = () => store.bootstrap('ops').proposals.find(p => p.id === id);
  const fingerprint = p => sha(canonical({ records: p.records, baseHashes: p.baseHashes }));
  repo.updateRun(run.id, {
    status: 'running',
    repairRound: 1,
    sourceVersions: [{ id: 'doc', snapshotId: source.snapshotId }],
  });
  const change = {
    proposalId: id,
    expectedHash: fingerprint(draft()),
    patches: [{ id: 'a', text: '活动适用范围为美国。' }],
    reason: '按原文限定地区',
  };
  assert.throws(
    () =>
      store.repairCandidate(
        repo.getRun(run.id),
        { ...change, patches: [{ id: 'a', changes: { text: '活动适用范围为美国。' } }] },
        'repair-wrapped'
      ),
    /改动字段直接/
  );
  assert.equal(fingerprint(draft()), change.expectedHash);
  const receipt = store.repairCandidate(repo.getRun(run.id), change, 'repair-sample');
  assert.equal(receipt.amended, 1);
  assert.deepEqual(store.repairCandidate(repo.getRun(run.id), change, 'repair-sample'), receipt);
  assert.throws(
    () => store.repairCandidate(repo.getRun(run.id), change, 'repair-stale'),
    /版本已变化/
  );
  assert.equal(
    store.snapshot.records.some(r => r.id === 'a'),
    false
  );
  const pending = draft();
  repo.updateRun(run.id, {
    status: 'partial',
    qualityReview: {
      directoryPolicy: directoryPolicyVersion,
      verdict: 'needs_human',
      routingVersion: 1,
      proposalHashes: { [id]: fingerprint(pending) },
      clearedRecords: [{ proposalId: id, recordIds: [topic.id, 'a'] }],
      findings: [
        {
          severity: 'needs_human',
          description: '哪个口径生效？',
          proposalIds: [id],
          recordIds: ['b'],
        },
        {
          severity: 'needs_evidence',
          description: '需要外部签收单',
          proposalIds: [id],
          recordIds: ['b'],
        },
      ],
    },
  });
  const work = store.bootstrap('ops').reviewWork;
  assert.deepEqual(work.readyRecords[id], [topic.id, 'a']);
  assert.equal(work.questions.length, 1);
  assert.equal(work.evidenceRequests.length, 1);
  assert.throws(
    () =>
      command({
        action: 'review',
        proposalId: id,
        decision: 'accepted',
        expectedHash: pending.expectedHash,
        reason: '尝试整组发布',
      }),
    /可发布的条目已变化/
  );
  command({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id, expectedHash: pending.expectedHash, recordIds: [topic.id, 'a'] }],
  });
  assert.deepEqual(
    draft().records.map(r => r.id),
    ['b']
  );
  assert.ok(store.snapshot.records.some(r => r.id === 'a'));
  assert.ok(!store.snapshot.records.some(r => r.id === 'b'));
  assert.deepEqual(store.bootstrap('ops').reviewWork.readyIds, []);
});

test('repair binds the read version, refreshes conflicts and resolves only unique evidence', async t => {
  const { store, source, evidence, topic, command } = setup(t);
  const sources = new SourceService(store, { codeRoot });
  const agent = new KnowledgeAgent(store, sources, { codeRoot, automatic: false });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  command({ action: 'upsert', record: topic });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  const { snapshotId } = source;
  agent.repo.read(run.id, 'doc', snapshotId, 'block', ['b']);
  const create = id =>
    command(
      {
        action: 'upsert',
        record: {
          id,
          kind: 'claim',
          ontologyId: 'ops',
          objectId: topic.id,
          name: id,
          text: '十一月活动',
          evidence,
        },
      },
      { actor: 'agent', runId: run.id }
    ).proposalIds[0];
  const proposalId = create('claim-a'),
    other = create('claim-b');
  agent.repo.updateRun(run.id, {
    status: 'running',
    repairRound: 1,
    sourceVersions: [{ id: 'doc', snapshotId }],
  });
  const read = () => agent.invoke(run.id, 'read_candidates', { proposalId });
  const change = {
    proposalId,
    expectedHash: 'read',
    reason: '按原文限定范围',
    patches: [
      {
        id: 'claim-a',
        text: '十一月活动适用于美国。',
        evidence: [{ ...evidence[0], snapshotId: 'read' }],
      },
    ],
  };
  const revise = (patch = {}, callId) =>
    agent.invoke(run.id, 'revise_candidate', { ...change, ...patch }, callId);
  await assert.rejects(revise(), /重新 read_candidates/);
  const first = (await read()).items[0];
  await assert.rejects(
    revise({ proposalId: other, patches: [{ id: 'claim-b', text: '另一项' }] }),
    /重新 read_candidates/
  );
  const external = store.repairCandidate(
    agent.repo.getRun(run.id),
    {
      ...change,
      expectedHash: first.hash,
      patches: [{ id: 'claim-a', text: '活动在十一月。' }],
    },
    'external-revision'
  );
  await assert.rejects(revise(), /版本已变化/);
  const fresh = (await read()).items[0];
  assert.equal(fresh.hash, external.hash);
  assert.notEqual(fresh.hash, first.hash);
  await assert.rejects(revise({ expectedHash: first.hash }), /版本已变化/);
  await read();
  await assert.rejects(
    revise({ patches: [{ id: 'claim-b', text: '不能跨建议修改' }] }),
    /只提交该建议/
  );
  await read();
  await assert.rejects(
    revise({ patches: [{ id: 'claim-a', evidence: [{ ...evidence[0], snapshotId: 'wrong' }] }] }),
    /超出冻结材料/
  );
  await read();
  const saved = await revise({}, 'repair-by-read');
  assert.equal(saved.amended, 1);
  assert.deepEqual(await revise({}, 'repair-by-read'), saved);
  assert.deepEqual((await read()).items[0].record.evidence, evidence);
  assert.deepEqual(
    agent.repo.getRun(run.id).repairErrors.map(x => x.proposalId),
    [other]
  );
  const second = 'a'.repeat(64);
  agent.repo.read(run.id, 'doc', second, 'block', ['b']);
  agent.repo.updateRun(run.id, {
    sourceVersions: [
      { id: 'doc', snapshotId },
      { id: 'doc', snapshotId: second },
    ],
  });
  await assert.rejects(revise(), /无法唯一确定/);
  assert.equal((await read()).items[0].hash, saved.hash);
});

test('repairing a changed dependency requires its entire current version and a new review', async t => {
  const { store, source, evidence, topic, command } = setup(t);
  const sources = new SourceService(store, { codeRoot });
  const agent = new KnowledgeAgent(store, sources, { codeRoot, automatic: false });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  command({ action: 'upsert', record: topic });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  agent.repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
  const record = {
    id: 'rule',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '活动时间',
    text: '活动时间为十一月。',
    evidence,
  };
  const created = command({ action: 'upsert', record }, { actor: 'agent', runId: run.id });
  const pending = () => store.bootstrap('ops').proposals.find(p => p.id === created.proposalIds[0]);
  const prior = pending(),
    oldReview = {
      verdict: 'passed',
      proposalHashes: { [prior.id]: proposalHash(prior) },
      recordProofs: recordReviewProofs(prior),
    };
  command({ action: 'upsert', record: { ...topic, body: '当届活动说明。'.repeat(2000) } });
  agent.repo.updateRun(run.id, {
    status: 'running',
    repairRound: 1,
    baseRecords: [],
    sourceVersions: [{ id: 'doc', snapshotId: source.snapshotId }],
  });
  const candidates = await agent.invoke(run.id, 'read_candidates', { proposalId: prior.id });
  assert.deepEqual(candidates.items[0].changedReferences, [{ id: topic.id, name: topic.name }]);
  const first = await agent.invoke(run.id, 'get_record', { id: topic.id });
  assert.ok(first.nextOffset);
  const recheck = (id, hash) =>
    agent.invoke(run.id, 'revise_candidate', {
      proposalId: prior.id,
      expectedHash: proposalHash(prior),
      referenceHashes: { [id]: hash },
      reason: '核对更新后的活动说明和原文，适用范围相同',
    });
  await assert.rejects(recheck(topic.id, first.hash), /读完/);
  await assert.rejects(recheck(record.id, first.hash), /修改目标本身/);
  let page = first;
  while (page.nextOffset !== null)
    page = await agent.invoke(run.id, 'get_record', { id: topic.id, offset: page.nextOffset });
  await assert.rejects(recheck(topic.id, prior.baseHashes[topic.id]), /版本已变化/);
  await recheck(topic.id, first.hash);
  const revised = pending();
  assert.equal(revised.targetChanged, false);
  assert.deepEqual(revised.records, prior.records);
  assert.deepEqual(approvedRecords(revised, oldReview), []);
  const signed = {
    ...oldReview,
    directoryPolicy: directoryPolicyVersion,
    proposalHashes: { [prior.id]: proposalHash(revised) },
  };
  agent.repo.updateRun(run.id, { status: 'completed', qualityReview: signed });
  command({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id: prior.id, expectedHash: revised.expectedHash }],
  });
  assert.equal(store.snapshot.records.find(r => r.id === record.id).objectId, topic.id);
});

test('a silent reviewer reconnects once without redoing extraction or losing the proposal', async t => {
  const { store, topic } = setup(t),
    sources = new SourceService(store, { codeRoot });
  let executions = 0,
    reviews = 0;
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    executor: async ({ tool }) => {
      executions++;
      await tool('read_source', { sourceId: 'doc' });
      await tool('submit_changes', { records: [topic], reason: '新增候选' });
      return tool('finish', {
        summary: '已核对',
        sourceCoverage: [{ sourceId: 'doc', summary: '范围已核对' }],
      });
    },
    reviewer: async () => {
      reviews++;
      throw Object.assign(Error('模型连续 45 分钟无进展'), { code: 'TURN_IDLE', status: 504 });
    },
  });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  agent.schedulePump = () => {};
  await agent.execute(run);
  const queued = agent.repo.getRun(run.id);
  assert.equal(queued.status, 'queued');
  assert.ok(queued.reviewReady);
  assert.equal(queued.connectionRetries, 1);
  await agent.execute(queued);
  const failed = agent.repo.getRun(run.id);
  assert.equal(executions, 1);
  assert.equal(reviews, 2);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.qualityReview.verdict, 'error');
  assert.ok(failed.reviewReady);
  assert.equal(failed.changes.length, 1);
  assert.equal(failed.changes[0].proposalId, queued.changes[0].proposalId);
  assert.match(failed.phase, /重连后仍无响应/);
});

test('仅在原审查超时重连且无进展时，允许指定当前会话改用原执行模型独立复审一次', async t => {
  const { store, topic } = setup(t),
    sources = new SourceService(store, { codeRoot });
  const started = Promise.withResolvers(),
    wait = Promise.withResolvers();
  const models = [];
  let executions = 0;
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    executor: async ({ tool }) => {
      executions++;
      await tool('read_source', { sourceId: 'doc' });
      await tool('submit_changes', { records: [topic], reason: '新增候选' });
      return tool('finish', {
        summary: '已核对',
        sourceCoverage: [{ sourceId: 'doc', summary: '范围已核对' }],
      });
    },
    reviewer: async (a, run, control) => {
      const { model } = modelForRun(run, 'review');
      models.push(model);
      if (models.length === 1)
        throw Object.assign(Error('模型连续 45 分钟无进展'), { code: 'TURN_IDLE', status: 504 });
      if (models.length === 2) {
        a.repo.updateRun(run.id, {
          qualityReview: {
            verdict: 'running',
            model,
            startedAt: new Date().toISOString(),
            threadId: 'silent',
          },
        });
        control.session = { interrupt: async () => wait.reject(Error('任务已停止')) };
        started.resolve();
        return wait.promise;
      }
      return {
        verdict: 'passed',
        summary: '已独立核对',
        threadId: 'new-review',
        model,
        findings: [],
      };
    },
  });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  agent.schedulePump = () => {};
  const original = agent.withReviewer(
    agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] })
  );
  const selection = {
    execute: { model: 'writer', effort: 'high' },
    review: { model: 'reviewer', effort: 'medium' },
  };
  const run = agent.repo.updateRun(original.id, {
    definition: { ...original.definition, modelConfiguration: selection },
  });
  const request = {
    action: 'switch-stalled-review',
    expectedThreadId: 'silent',
    expectedModel: 'writer',
  };
  await assert.rejects(agent.control(run.id, request), /超时重连/);
  await agent.execute(run);
  const retry = agent.execute(agent.repo.getRun(run.id));
  await started.promise;
  const active = agent.controls.get(run.id);
  const live = agent.repo.getRun(run.id);
  active.reviewClock = { threadId: 'silent', at: Date.now() - 4 * 60000 };
  assert.equal(agent.reviewWait(live), null);
  active.reviewClock.at -= 60000;
  assert.equal(agent.reviewWait(live).minutes, 5);
  assert.equal(agent.reviewWait(live).target, undefined);
  active.reviewClock.at -= 10 * 60000;
  assert.equal(agent.reviewWait(live).target, 'writer');
  active.reviewClock = null;
  await assert.rejects(agent.control(run.id, { ...request, expectedThreadId: 'old' }), /超时重连/);
  await assert.rejects(
    agent.control(run.id, { ...request, expectedModel: 'external' }),
    /超时重连/
  );
  await agent.control(run.id, request);
  await retry;
  const after = agent.repo.getRun(run.id);
  assert.equal(after.status, 'completed');
  assert.equal(executions, 1);
  assert.deepEqual(models, ['reviewer', 'reviewer', 'writer']);
  assert.equal(after.qualityReview.threadId, 'new-review');
  assert.equal(after.qualityReview.model, 'writer');
  assert.deepEqual(after.definition.modelConfiguration, selection);
  assert.equal(modelForRun(after, 'review').model, 'reviewer');
  await assert.rejects(agent.control(run.id, request), /超时重连/);
});

test('repair, independent re-review and metering preserve the original job', async t => {
  const { store, topic } = setup(t),
    sources = new SourceService(store, { codeRoot });
  let reviews = 0;
  const ids = [];
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot,
    automatic: false,
    executor: async ({ run, tool }) => {
      ids.push(run.id);
      await tool('read_source', { sourceId: 'doc' });
      if (!run.repairRound) await tool('submit_changes', { records: [topic], reason: '新增候选' });
      return tool('finish', {
        summary: '已核对',
        sourceCoverage: [{ sourceId: 'doc', summary: '范围已核对' }],
      });
    },
    reviewer: async (_agent, run) => {
      reviews++;
      return {
        verdict: reviews === 1 ? 'changes_requested' : 'passed',
        findings: reviews === 1 ? [{ severity: 'blocking', description: '修订范围' }] : [],
        summary: '已核对',
        threadId: 'review-' + reviews,
      };
    },
  });
  t.after(async () => {
    await agent.close();
    await sources.close();
  });
  const run = agent.repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  await agent.pump();
  assert.deepEqual(ids, [run.id, run.id]);
  assert.equal(reviews, 2);
  assert.equal(agent.repo.getRun(run.id).status, 'completed');
  const ledger = agent.repo.tokens,
    connection = { threadId: 'test-thread', model: 'model' };
  ledger.start(run, connection, 'one', 'repair');
  ledger.observe(run.id, connection.threadId, 'one', {
    total: { totalTokens: 100, inputTokens: 80, outputTokens: 20 },
    last: { totalTokens: 100 },
  });
  ledger.start(run, connection, 'two', 'review');
  for (let i = 0; i < 2; i++)
    ledger.observe(run.id, connection.threadId, 'two', {
      total: { totalTokens: 130, inputTokens: 105, outputTokens: 25 },
      last: { totalTokens: 30 },
    });
  const metric = ledger.summary(run, { includeReports: true });
  assert.deepEqual(
    metric.turns.map(t => t.tokens.totalTokens),
    [100, 30]
  );
  assert.equal(metric.totals.totalTokens, 130);
  assert.equal(metric.turns[1].reports.length, 1);
});

test('partial clearance requires independently read originals, stable dependency closure and precise finding targets', () => {
  const e = { sourceId: 's', snapshotId: 'v', blockId: 'b' },
    p = {
      id: 'p',
      records: [
        { id: 'object', kind: 'concept', evidence: [e] },
        { id: 'a', kind: 'claim', objectId: 'object', evidence: [e] },
        { id: 'b', kind: 'claim', objectId: 'object', evidence: [e] },
      ],
    };
  const review = {
    verdict: 'needs_human',
    findings: [{ severity: 'needs_human', proposalIds: ['p'], recordIds: ['b'] }],
    clearedRecords: [{ proposalId: 'p', recordIds: ['object', 'a'] }],
  };
  const all = new Set(p.records.map(r => 'p/' + r.id));
  assert.throws(() => validateTargets(review, [p], new Set(), all), /独立读取原始依据/);
  assert.deepEqual(validateTargets(review, [p], new Set(['s:v:b']), all), []);
  assert.deepEqual(closedSelection(p, ['a', 'b']), []);
  assert.throws(
    () =>
      validateTargets(
        { ...review, clearedProposalIds: ['p'], clearedRecords: [] },
        [p],
        new Set(['s:v:b']),
        all
      ),
    /未解决/
  );
});

test('unchanged signed records survive a sibling edit while changed dependencies lose clearance', () => {
  const p = {
    id: 'group',
    baseHashes: { topic: null },
    records: [
      { id: 'topic', kind: 'concept', name: '活动' },
      { id: 'a', kind: 'claim', objectId: 'topic', text: 'A' },
      { id: 'b', kind: 'claim', objectId: 'topic', text: 'B' },
    ],
  };
  const q = { verdict: 'needs_human', recordProofs: recordReviewProofs(p) };
  const changed = structuredClone(p);
  changed.records[2].text = 'B2';
  assert.deepEqual(approvedRecords(changed, q), ['topic', 'a']);
  changed.records[0].name = '另一活动';
  assert.deepEqual(approvedRecords(changed, q), []);
  const original = {
    ...p.records[0],
    fields: { year: 2026 },
    aliases: [],
    evidence: [{ quote: '甲' }],
    runId: 'r1',
  };
  const copy = {
    ...original,
    fields: { year: 2026, market: 'US' },
    evidence: [{ quote: '乙' }],
    runId: 'r2',
  };
  const merged = mergeReviewedRecord(original, copy);
  assert.equal(merged.evidence.length, 2);
  assert.equal(merged.fields.market, 'US');
  assert.equal(mergeReviewedRecord(original, { ...copy, fields: { year: 2025 } }), null);
  assert.equal(mergeReviewedRecord(p.records[1], { ...p.records[1], text: '另一口径' }), null);
});

test('review checkpoint separates repeated targets and new issues without starting a fourth review', () => {
  const issue = (id, description) => ({
    severity: 'blocking',
    proposalIds: ['group'],
    recordIds: [id],
    description,
  });
  const review = findings => ({ routingVersion: 1, verdict: 'changes_requested', findings });
  const run = { repairRound: 1, attempt: 2 },
    a = trackRepairIssues(run, review([issue('a', '日期不明')]));
  const b = trackRepairIssues(
    { ...run, qualityReview: a, repairRound: 2 },
    review([issue('a', '日期仍需收窄'), issue('b', '新发现分母错误')])
  );
  assert.deepEqual(
    b.findings.map(f => f.attemptedFixes),
    [1, 0]
  );
  const checkpoint = reviewOutcome({ ...run, repairRound: 2 }, b);
  assert.equal(checkpoint.status, 'partial');
  assert.equal(checkpoint.reviewCheckpoint.sameTarget, 1);
  assert.equal(checkpoint.reviewCheckpoint.newTargets, 1);
  const c = trackRepairIssues(
    { ...run, qualityReview: b, repairRound: 3 },
    review([issue('a', '日期待订')])
  );
  assert.equal(c.findings[0].attemptedFixes, 2);
  assert.equal(reviewOutcome({ ...run, repairRound: 3 }, c).status, 'partial');
});

test('five execution attempts and two repairs produce three independent reviews including the current review', () => {
  const first = { verdict: 'changes_requested', threadId: 'review1' },
    second = { verdict: 'changes_requested', threadId: 'review2' };
  const run = {
    status: 'running',
    phase: 'AI 返工中 · 第 5 轮',
    turnCount: 5,
    attempt: 5,
    repairRound: 2,
    reviewHistory: [
      first,
      { ...first },
      { verdict: 'error' },
      { verdict: 'not_applicable' },
      second,
    ],
    qualityReview: { verdict: 'running', threadId: 'review3' },
  };
  assert.deepEqual(reviewProgress(run), {
    completed: 2,
    inProgress: true,
    repairs: 2,
    checkpoint: false,
  });
  assert.equal(displayRunPhase(run), 'AI 返工中');
  const finished = {
    ...run,
    status: 'partial',
    phase: '返工后仍有未解决问题，需检查',
    qualityReview: { ...run.qualityReview, verdict: 'changes_requested' },
  };
  assert.deepEqual(reviewProgress(finished), {
    completed: 3,
    inProgress: false,
    repairs: 2,
    checkpoint: true,
  });
  assert.equal(displayRunPhase(finished), '三轮审查完成，等待定向处理');
  const cleared = { ...finished, qualityReview: { ...finished.qualityReview, verdict: 'passed' } };
  assert.equal(reviewProgress(cleared).checkpoint, false);
});

test('skipping an approved record requires its own checked facts, read sources, and unchanged dependencies', () => {
  const e = { sourceId: 's', snapshotId: 'v', blockId: 'b' },
    image = { sourceId: 's', snapshotId: 'v2', mediaId: 'm' };
  const p = {
    id: 'p',
    baseHashes: {},
    records: [
      { id: 'topic', kind: 'concept', evidence: [e] },
      {
        id: 'a',
        kind: 'claim',
        objectId: 'topic',
        text: '详情页在 24 小时内显示倒计时',
        evidence: [e, image],
      },
    ],
  };
  const agent = {
    evidenceSource: () => ({
      snapshot: { blocks: [{ id: 'b', text: '直播间提前 12 小时，详情页提前 24 小时。' }] },
      version: { blockIds: ['b'] },
    }),
  };
  const packet = candidatePacket(agent, {}, [p]);
  const q = { verdict: 'passed', proposalHashes: { p: proposalHash(p) } },
    proofs = recordReviewProofs(p);
  assert.deepEqual(reusableCheckedRecords(p, q, new Set()), []);
  assert.deepEqual(approvedRecords(p, q), ['topic', 'a']);
  const topic = {
    proposalId: 'p',
    recordId: 'topic',
    fact: '该规则包含直播间和详情页两个场域',
    anchors: [{ index: 0, excerpt: '直播间提前 12 小时' }],
  };
  const claim = {
    proposalId: 'p',
    recordId: 'a',
    fact: '详情页展示倒计时的阈值为 24 小时',
    anchors: [
      { index: 0, excerpt: '详情页提前 24 小时' },
      { index: 1, excerpt: 'PDP 阈值 24h' },
    ],
  };
  assert.throws(() => packet.recordChecks({ checks: [topic] }), /先.*读取/);
  packet.read();
  assert.throws(() => packet.recordChecks({ checks: [topic, claim] }), /未读取/);
  assert.equal(packet.verifications.size, 0);
  packet.evidence.add('s:v2:m');
  assert.throws(
    () => packet.recordChecks({ checks: [{ ...claim, anchors: claim.anchors.slice(0, 1) }] }),
    /每个引用版本/
  );
  assert.throws(
    () =>
      packet.recordChecks({
        checks: [{ ...topic, anchors: [{ index: 0, excerpt: '提前三小时' }] }],
      }),
    /不符/
  );
  packet.recordChecks({ checks: [topic, claim] });
  q.verificationByRecord = Object.fromEntries(
    [...packet.verifications].map(([key, v]) => [key, { ...v, proof: proofs[key.split('/')[1]] }])
  );
  assert.deepEqual(reusableCheckedRecords(p, q, new Set()), ['topic', 'a']);
  assert.deepEqual(reusableCheckedRecords(p, q, new Set(['s:v2:m'])), ['topic']);
  delete q.verificationByRecord['p/topic'];
  assert.deepEqual(reusableCheckedRecords(p, q, new Set()), []);
});

test('turn telemetry groups repair and independent review by review session rather than task attempt', t => {
  const { repo } = setup(t);
  const run = {
    id: 'round-usage',
    attempt: 5,
    status: 'partial',
    qualityReview: { verdict: 'changes_requested', threadId: 'third' },
    reviewHistory: [
      { verdict: 'changes_requested', threadId: 'first' },
      { verdict: 'changes_requested', threadId: 'second' },
    ],
  };
  for (const [threadId, stage, tokens] of [
    ['fix', 'repair', 94],
    ['third', 'review', 36],
  ]) {
    repo.tokens.start(run, { threadId }, 'turn', stage);
    repo.tokens.observe(run.id, threadId, 'turn', { total: { totalTokens: tokens } });
  }
  const usage = repo.tokens.summary(run);
  assert.equal(usage.reviewRounds.length, 1);
  assert.equal(usage.reviewRounds[0].round, 3);
  assert.equal(usage.reviewRounds[0].totalTokens, 130);
  assert.equal(usage.turns.filter(t => t.businessRound === 3).length, 2);
});

test('incompatible pending versions and their dependents stay off both publication entry points', t => {
  const { store, repo, command, source, topic, evidence } = setup(t);
  const propose = name => {
    const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
    repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
    const records = [
      { ...topic, name },
      {
        id: 'claim-' + name,
        kind: 'claim',
        ontologyId: 'ops',
        name,
        objectId: topic.id,
        text: '活动范围为美国',
        evidence,
      },
    ];
    const x = command(
      { action: 'batch', records, reason: '依据同一份资料核对' },
      { actor: 'agent', runId: run.id }
    );
    const p = store.bootstrap('ops').proposals.find(v => v.id === x.proposalIds[0]);
    repo.updateRun(run.id, { status: 'running' });
    repo.updateRun(run.id, {
      status: 'completed',
      qualityReview: {
        directoryPolicy: directoryPolicyVersion,
        verdict: 'passed',
        proposalHashes: {
          [p.id]: sha(canonical({ records: p.records, baseHashes: p.baseHashes })),
        },
      },
    });
    return p;
  };
  const a = propose('first'),
    b = propose('second');
  const work = store.bootstrap('ops').reviewWork;
  assert.deepEqual(work.incompatibleIds, [topic.id]);
  assert.deepEqual(work.readyRecords, {});
  assert.throws(
    () => command({ action: 'review', decision: 'accepted', proposalId: a.id }),
    /尚未通过/
  );
  assert.throws(
    () =>
      command({
        action: 'publishReviewed',
        ontologyId: 'ops',
        proposals: [{ id: b.id, expectedHash: b.expectedHash }],
      }),
    /尚未通过/
  );
  assert.equal(
    store.snapshot.records.some(r => r.id === topic.id),
    false
  );
});

test('publishing approved sibling batches preserves both sources of a shared object', t => {
  const { store, repo, source, topic, command } = setup(t);
  const create = (suffix, quote) => {
    const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
    repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
    const object = { ...topic, evidence: [{ ...topic.evidence[0], quote }] };
    const x = command(
      {
        action: 'batch',
        records: [
          object,
          {
            id: 'claim-' + suffix,
            kind: 'claim',
            ontologyId: 'ops',
            name: suffix,
            objectId: topic.id,
            text: '活动范围为美国',
            evidence: object.evidence,
          },
        ],
        reason: '独立冻结来源',
      },
      { actor: 'agent', runId: run.id }
    );
    const p = store.bootstrap('ops').proposals.find(v => v.id === x.proposalIds[0]);
    repo.updateRun(run.id, { status: 'running' });
    repo.updateRun(run.id, {
      status: 'completed',
      qualityReview: {
        directoryPolicy: directoryPolicyVersion,
        verdict: 'passed',
        proposalHashes: {
          [p.id]: sha(canonical({ records: p.records, baseHashes: p.baseHashes })),
        },
      },
    });
    return p;
  };
  const a = create('a', '活动范围为美国'),
    b = create('b', '时间为十一月');
  command({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id: a.id, expectedHash: a.expectedHash }],
  });
  assert.ok(store.bootstrap('ops').reviewWork.readyIds.includes(b.id));
  command({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id: b.id, expectedHash: b.expectedHash }],
  });
  assert.deepEqual(
    store.snapshot.records
      .find(r => r.id === topic.id)
      .evidence.map(e => e.quote)
      .sort(),
    ['活动范围为美国', '时间为十一月'].sort()
  );
});

test('archived signed versions supply old fingerprints and overlapping original evidence reopens the affected checks', t => {
  const { store, repo, source, evidence, topic, command } = setup(t),
    run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
  const records = [
    topic,
    ...['a', 'b'].map(id => ({
      id,
      kind: 'claim',
      ontologyId: 'ops',
      name: id,
      objectId: topic.id,
      text: '活动范围为美国',
      evidence,
    })),
  ];
  const x = command(
    { action: 'batch', records, reason: '初次提炼' },
    { actor: 'agent', runId: run.id }
  );
  const pending = () => store.bootstrap('ops').proposals.find(p => p.id === x.proposalIds[0]);
  const p = pending(),
    hash = sha(canonical({ records: p.records, baseHashes: p.baseHashes }));
  const q = {
    routingVersion: 1,
    threadId: 'old-review',
    verdict: 'needs_human',
    proposalHashes: { [p.id]: hash },
    clearedRecords: [{ proposalId: p.id, recordIds: [topic.id, 'a'] }],
  };
  repo.updateRun(run.id, {
    status: 'running',
    sourceVersions: [{ id: 'doc', snapshotId: source.snapshotId }],
  });
  store.repairCandidate(
    repo.getRun(run.id),
    {
      proposalId: p.id,
      expectedHash: hash,
      patches: [{ id: 'b', text: '活动适用于美国。' }],
      reason: '限定范围',
    },
    'repair-delta'
  );
  const current = pending(),
    recovered = withSavedProofs(store.db, run.id, q);
  assert.deepEqual(approvedRecords(current, recovered), [topic.id, 'a']);
  assert.ok(
    changedReviewEvidence(store.db, run.id, q, [current]).has(
      ['doc', source.snapshotId, 'b'].join(':')
    )
  );
  const extra = { ...evidence[0], blockId: 'extra' };
  const citationOnly = {
    ...p,
    records: p.records.map(r => (r.id === 'b' ? { ...r, evidence: [...r.evidence, extra] } : r)),
  };
  assert.deepEqual(
    [...changedReviewEvidence(store.db, run.id, q, [citationOnly])],
    [['doc', source.snapshotId, 'extra'].join(':')]
  );
  assert.ok(
    atReviewCheckpoint({
      status: 'partial',
      repairRound: 2,
      qualityReview: { verdict: 'changes_requested' },
    })
  );
});

test('automatic publication keeps human decisions separate and schedules one cited overview per edition', t => {
  const { store, repo, source, evidence, topic, command } = setup(t);
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
  const fact = {
    id: 'eligible',
    kind: 'claim',
    ontologyId: 'ops',
    name: '地区',
    text: '活动范围为美国。',
    objectId: topic.id,
    evidence,
  };
  const held = { ...fact, id: 'uncertain', name: '范围未定', scopeUncertain: true };
  const {
    proposalIds: [id],
  } = command({ action: 'batch', records: [topic, fact, held] }, { actor: 'agent', runId: run.id });
  const p = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload
  );
  const review = {
    directoryPolicy: directoryPolicyVersion,
    verdict: 'passed',
    routingVersion: 1,
    threadId: 'writer',
    proposalHashes: { [id]: proposalHash(p) },
  };
  repo.updateRun(run.id, { status: 'reading' });
  repo.updateRun(run.id, { status: 'running', threadId: 'writer' });
  repo.updateRun(run.id, { status: 'completed', qualityReview: review });
  const agent = { repo, create: (input, options) => repo.createRun(input, options) };
  const policy = new ReviewedPublication(store, agent);
  policy.configure('ops', true, store.publication().generation);
  assert.deepEqual(store.automaticPublicationPlan('ops'), []);
  repo.updateRun(run.id, { qualityReview: { ...review, threadId: 'independent' } });
  const choices = store.automaticPublicationPlan('ops');
  assert.deepEqual(new Set(choices[0].recordIds), new Set([topic.id, fact.id]));
  assert.throws(
    () =>
      command(
        { action: 'publishReviewed', ontologyId: 'ops', proposals: choices },
        { actor: 'agent', runId: run.id }
      ),
    /不能自行发布/
  );
  policy.tick();
  const final = store.snapshot.records.find(r => r.id === fact.id),
    edition = store.publicationPolicy('ops');
  assert.equal(final.provenance, 'agent');
  assert.equal(final.runId, run.id);
  assert.ok(!store.snapshot.records.some(r => r.id === held.id));
  assert.deepEqual(store.bootstrap('ops').reviewWork.humanPublishIds, [id]);
  const history = publishedRunChanges(store.db, {
    changes: [{ proposalId: id, state: 'pending', recordIds: [topic.id, fact.id, held.id] }],
  });
  assert.deepEqual(
    history.map(c => [c.state, c.recordIds]),
    [
      ['adopted', [topic.id, fact.id]],
      ['pending', [held.id]],
    ]
  );
  assert.equal(
    displayRunPhase({ qualityReview: review, phase: '审查通过，待发布' }, [history[0]]),
    '审查通过，已发布'
  );
  const overview = repo.getRun(edition.overview_run);
  assert.equal(overview.trigger, 'publication');
  assert.equal(overview.publishedGeneration, edition.dirty);
  assert.deepEqual(overview.sourceIds, []);
  new ReviewedPublication(store, agent).tick();
  assert.equal(
    repo.listRuns({ ontologyId: 'ops' }).filter(r => r.taskType === 'overview').length,
    1
  );
  command({
    action: 'upsert',
    record: { id: 'ops', overview: '美国活动。[地区](knowledge:eligible)' },
  });
  command({
    action: 'upsert',
    record: { ...fact, id: 'new-rule', name: '活动时间', text: '活动在十一月。' },
  });
  // A scheduled or failed edition is not a baseline for incremental editing.
  const unfinished = store.publicationPolicy('ops');
  assert.doesNotMatch(policy.overviewInstruction('ops', unfinished), /只调整受影响/);
  const incremental = policy.overviewInstruction('ops', { ...unfinished, covered: edition.dirty });
  const draftRun = repo.createRun({
    ontologyId: 'ops',
    taskType: 'overview',
    sourceIds: [],
    instruction: '校正综述引用',
  });
  const draft = command(
    {
      action: 'batch',
      records: [{ id: 'ops', kind: 'ontology', overview: '[地区](knowledge:eligible)' }],
      ontologyId: 'ops',
      forceReview: true,
    },
    { actor: 'agent', runId: draftRun.id }
  );
  const draftId = draft.proposalIds[0];
  const version = () =>
    JSON.parse(store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(draftId).payload);
  store.repairCandidate(
    { ...draftRun, repairRound: 1 },
    {
      proposalId: draftId,
      expectedHash: proposalHash(version()),
      patches: [
        { id: 'ops', overview: '[地区](knowledge:eligible) 和 [时间](knowledge:new-rule)' },
      ],
      reason: '补充范围',
    },
    'repair-overview-references'
  );
  assert.ok(version().baseHashes.eligible);
  assert.ok(version().baseHashes['new-rule']);
  command({
    action: 'upsert',
    record: { ...fact, id: 'new-rule', name: '活动时间', text: '十月口径。' },
  });
  assert.ok(
    store
      .proposalChangedReferences(version(), new Map(store.snapshot.records.map(r => [r.id, r])))
      .some(ref => ref.id === 'new-rule')
  );
  assert.match(incremental, /只调整受影响/);
  assert.match(incremental, /new-rule/);
  assert.ok(!incremental.includes('"eligible"'));
  const stored = store.db
    .prepare("SELECT payload FROM proposals WHERE state='accepted'")
    .all()
    .map(v => JSON.parse(v.payload));
  assert.equal(stored[0].review.by, 'review-policy');
  assert.throws(
    () =>
      repo.createRun(
        { ontologyId: 'ops', taskType: 'maintenance', sourceIds: ['doc'] },
        { trigger: 'publication', publishedGeneration: edition.scheduled }
      ),
    /未授权/
  );
});

test('综述可独立随人工发布更新，当前综述以外的候选不受此授权', t => {
  const { store, repo, source, evidence, topic, command } = setup(t);
  const fact = {
    id: 'region',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '活动地区',
    text: '本届活动在美国。',
    evidence,
  };
  command({ action: 'batch', ontologyId: 'ops', records: [topic, fact] });
  const writer = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
  repo.read(writer.id, 'doc', source.snapshotId, 'block', ['b']);
  const {
    proposalIds: [other],
  } = command(
    { action: 'batch', ontologyId: 'ops', records: [{ ...fact, id: 'pending-region' }] },
    { actor: 'agent', runId: writer.id }
  );
  const pending = id =>
    JSON.parse(store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload);
  function pass(run, id) {
    let overviewAudit;
    if (run.taskType === 'overview') {
      const corpus = overviewInventory(
        assessedClaims(store, { ontologyId: 'ops', projectId: 'all', includeAll: true })
      );
      const groups = [
        { section: '活动地区', topic: '适用市场', claimIds: corpus.items.map(c => c.id) },
      ];
      repo.updateRun(run.id, {
        overviewInventoryVersion: corpus.version,
        overviewTopicWork: groups,
      });
      overviewAudit = { hash: topicAuditHash(corpus.version, groups) };
    }
    repo.updateRun(run.id, { status: 'reading' });
    repo.updateRun(run.id, { status: 'running', threadId: 'writer-' + run.id });
    repo.updateRun(run.id, {
      status: 'completed',
      qualityReview: {
        overviewAudit,
        directoryPolicy: directoryPolicyVersion,
        verdict: 'passed',
        routingVersion: 1,
        threadId: 'review-' + run.id,
        proposalHashes: { [id]: proposalHash(pending(id)) },
      },
    });
  }
  pass(writer, other);
  const scheduler = new ReviewedPublication(store, {
    repo,
    create: (input, options) => repo.createRun(input, options),
  });
  const start = store.publication().generation;
  const settings = scheduler.configure('ops', undefined, start, true);
  assert.equal(settings.enabled, 0);
  assert.equal(settings.overviewEnabled, true);
  scheduler.tick();
  scheduler.tick();
  const edition = repo.getRun(store.publicationPolicy('ops').overview_run);
  assert.equal(edition.contract.version, taskContract('overview').version);
  assert.equal(edition.publishedGeneration, start);
  assert.deepEqual(edition.sourceIds, []);
  assert.equal(store.ontologyContext('ops').knowledge.automaticOverview, true);
  assert.equal(store.workspacePage('ops', 'guide').overviewEnabled, true);
  assert.deepEqual(store.automaticPublicationPlan('ops'), []);
  assert.throws(
    () =>
      store.autoPublishReviewed('ops', [
        { id: other, expectedHash: sha(canonical(pending(other))) },
      ]),
    /尚未通过/
  );
  const {
    proposalIds: [draft],
  } = command(
    {
      action: 'batch',
      ontologyId: 'ops',
      records: [
        {
          id: 'ops',
          kind: 'ontology',
          overview: '活动范围涵盖本届市场。\n\n## 活动地区\n\n[本届范围](knowledge:region)',
        },
      ],
      forceReview: true,
    },
    { actor: 'agent', runId: edition.id }
  );
  pass(edition, draft);
  scheduler.tick();
  scheduler.tick();
  repo.updateRun(edition.id, { contract: { ...edition.contract, version: 3 } });
  assert.match(
    scheduler.overviewInstruction('ops', store.publicationPolicy('ops')),
    /逐分项核对整篇/
  );
  repo.updateRun(edition.id, { contract: edition.contract });
  assert.equal(store.publicationPolicy('ops').covered, start);
  assert.equal(store.publicationPolicy('ops').dirty, start);
  assert.equal(
    repo.listRuns({ ontologyId: 'ops' }).filter(r => r.taskType === 'overview').length,
    1
  );
  assert.equal(
    store.db.prepare('SELECT state FROM proposals WHERE id=?').get(other).state,
    'pending'
  );
  command({ action: 'upsert', record: { ...fact, id: 'new-terms' } });
  command({ action: 'upsert', record: { ...fact, id: 'new-window' } });
  scheduler.tick();
  const update = repo.getRun(store.publicationPolicy('ops').overview_run);
  assert.notEqual(update.id, edition.id);
  assert.match(update.instruction, /只调整受影响/);
  assert.match(update.instruction, /new-terms/);
  assert.match(update.instruction, /new-window/);
  assert.equal(update.overviewSince, start);
  const bulk = Array.from({ length: 36 }, (_, i) => ({ ...fact, id: 'large-change-' + i }));
  command({ action: 'batch', ontologyId: 'ops', records: bulk });
  command({ action: 'upsert', record: { ...bulk[0], state: 'withdrawn' } });
  repo.updateRun(update.id, { status: 'reading' });
  repo.updateRun(update.id, { status: 'failed', error: '上轮未完成' });
  scheduler.tick();
  const large = repo.getRun(store.publicationPolicy('ops').overview_run);
  assert.equal(large.overviewSince, start);
  assert.match(large.instruction, /changesOnly=true/);
  const reader = new KnowledgeAgent(store, {}, { codeRoot, automatic: false });
  const changes = [];
  let offset = 0;
  do {
    const page = reader.publishedBrief(large, { changesOnly: true, offset });
    changes.push(...page.items);
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(changes.length, 38);
  assert.deepEqual(
    changes.find(r => r.id === bulk[0].id),
    { id: bulk[0].id, usable: false }
  );
  assert(!changes.some(r => r.id === 'region' || r.id === 'pending-region'));
  scheduler.configure('ops', undefined, store.publication().generation, false);
  assert.equal(store.publicationPolicy('ops').overviewEnabled, false);
  const dirty = store.publicationPolicy('ops').dirty;
  command({ action: 'upsert', record: { ...fact, id: 'paused-window' } });
  scheduler.tick();
  assert.equal(store.publicationPolicy('ops').dirty, dirty);
});

test('手动综述复用已发布知识，不展开资料来源；重试仍返回同一冻结代次', t => {
  const { store, source, evidence, topic, command } = setup(t);
  const fact = {
    id: 'known-market',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '活动地区',
    text: '活动范围为美国。',
    evidence,
  };
  command({ action: 'batch', ontologyId: 'ops', records: [topic, fact] });
  const agent = new KnowledgeAgent(store, {}, { codeRoot, automatic: false });
  agent.pump = () => {};
  const input = {
    ontologyId: 'ops',
    requestId: 'reader-overview',
    taskType: 'overview',
    sourceIds: [],
    instruction: '整理综述',
  };
  const run = agent.create(input);
  assert.equal(run.publishedGeneration, store.publication().generation);
  assert.deepEqual(run.sourceIds, []);
  assert.equal(run.contract.criteria.includes('retrieval'), true);
  const page = agent.publishedBrief(run, { claimIds: [fact.id, 'missing'] });
  assert.deepEqual(
    page.items.map(row => row.id),
    [fact.id]
  );
  assert.deepEqual(page.unavailableIds, ['missing']);
  const creator = agent.repo.createRun({ ontologyId: 'ops', sourceIds: [source.id] });
  command(
    {
      action: 'batch',
      ontologyId: 'ops',
      records: [{ ...fact, text: '范围待复核。' }],
      forceReview: true,
    },
    { actor: 'agent', runId: creator.id }
  );
  const pending = agent.publishedBrief(run, { claimIds: [fact.id] });
  assert.deepEqual(pending.items, []);
  assert.deepEqual(pending.unavailableIds, [fact.id]);
  command({ action: 'upsert', record: { ...fact, id: 'concurrent-fact' } });
  assert.equal(agent.create(input).id, run.id);
  assert.equal(agent.create(input).publishedGeneration, run.publishedGeneration);
});

test('独立核对按知识版本与事项逐批保存，更换审查会话后接着上批核验', t => {
  const { store, repo, command, evidence, topic } = setup(t);
  command({
    action: 'batch',
    ontologyId: 'ops',
    records: [
      topic,
      {
        kind: 'claim',
        id: 'published',
        ontologyId: 'ops',
        objectId: topic.id,
        name: '活动范围',
        text: '适用于本届。',
        evidence,
      },
    ],
  });
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: [], taskType: 'overview' });
  const items = Array.from({ length: 48 }, (_, i) => ({
    id: 'claim-' + i,
    version: 1,
    name: '报名范围',
    text: '核对美国本届的活动资格。',
  }));
  const groups = [{ section: '报名', topic: '准入', claimIds: items.map(c => c.id) }];
  const open = (mapping = groups) =>
    topicReviewQueue({
      db: store.db,
      repo,
      run: { ...run, overviewTopicWork: mapping },
      items,
      objects: new Map(),
    });
  const first = open(),
    page = first.next(null, 'reader-A');
  assert.ok(page.items.length > 1 && page.remaining === 48);
  const confirmation = {
    batchId: page.batchId,
    checkedEach: true,
    note: '逐条核对本届美国报名资格。',
    issues: [],
  };
  assert.throws(() => first.next({ ...confirmation, batchId: 'other' }, 'reader-A'), /先领取/);
  const next = first.next(confirmation, 'reader-A');
  assert.equal(next.verified, page.items.length);
  assert.equal(first.next(confirmation, 'reader-A').batchId, next.batchId);
  const resumed = open();
  assert.equal(resumed.next(null, 'reader-B').batchId, next.batchId);
  const last = resumed.next(
    {
      ...confirmation,
      batchId: next.batchId,
      issues: [{ n: next.items[0].n, reason: '此条适用于另一市场' }],
    },
    'reader-B'
  );
  assert.equal(last.remaining, 0);
  assert.equal(last.issues, 1);
  items[1].version++;
  const changed = saveTopics(
    groups,
    [
      { section: '报名', topic: '准入', removeNumbers: [1] },
      { section: '报名', topic: '实际执行', numbers: [1] },
    ],
    items
  );
  assert.deepEqual(
    open(changed)
      .next(null, 'reader-C')
      .items.map(c => c.n)
      .sort(),
    [1, 2]
  );
});

test('分项按陈述引用知识，拦住段末连续的标题清单', () => {
  const links = ['a', 'b', 'c'].map(id => '[依据 ' + id + '](knowledge:' + id + ')');
  const groups = [{ section: '业务', topic: '活动规则', claimIds: ['a', 'b', 'c'] }];
  const check = paragraph =>
    checkTopicCoverage(
      '业务总览。\n\n## 业务\n\n' + paragraph,
      groups,
      new Set(groups[0].claimIds)
    );
  assert.throws(() => check('本届计划。' + links.join('、') + '。'), /连续罗列/);
  assert.equal(
    check('本届计划见' + links[0] + '，范围由' + links[1] + '说明，执行结果见' + links[2] + '。')
      .claims,
    3
  );
});

test('撰写员按逐条意见移出错归，正文相同时复用原候选', async t => {
  const { store, repo, topic, evidence, command } = setup(t);
  const claim = {
    id: 'one',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '活动范围',
    text: '本届活动在美国。',
    evidence,
  };
  command({ action: 'batch', ontologyId: 'ops', records: [topic, claim] });
  const agent = new KnowledgeAgent(store, {}, { codeRoot, automatic: false });
  agent.pump = () => {};
  const run = agent.create({
    ontologyId: 'ops',
    taskType: 'overview',
    previewOnly: true,
    sourceIds: [],
  });
  repo.updateRun(run.id, {
    status: 'running',
    baseRecords: [store.snapshot.records.find(r => r.id === 'ops')],
  });
  const invoke = (name, args) => agent.invoke(run.id, name, args);
  await invoke('read_overview_knowledge', { view: 'full' });
  const section = '活动',
    old = { section, topic: '日期' };
  await invoke('save_overview_topics', { groups: [{ ...old, numbers: [1] }] });
  const body = {
    opening: '大促活动。',
    sections: [{ section, introduction: '本届范围见 [[1]]。' }],
    reason: '核对',
  };
  const draft = await invoke('submit_overview', body);
  const frozen = repo.getRun(run.id);
  const audit = topicReviewQueue({
    db: store.db,
    repo,
    run: frozen,
    items: agent.overviewCorpus(frozen).items,
    objects: new Map(),
  });
  const page = audit.next(null, 'reviewer');
  audit.next(
    {
      batchId: page.batchId,
      checkedEach: true,
      note: '此知识只讲市场。',
      issues: [{ n: 1, reason: '应归入市场' }],
    },
    'reviewer'
  );
  assert.equal(
    (await invoke('read_overview_knowledge', { view: 'corrections' })).items[0].reviewIssue,
    '应归入市场'
  );
  await invoke('save_overview_topics', {
    groups: [
      { ...old, removeNumbers: [1] },
      { section, topic: '市场', numbers: [1] },
    ],
  });
  assert.equal((await invoke('read_overview_knowledge', { view: 'corrections' })).total, 0);
  repo.updateRun(run.id, { repairRound: 1 });
  const amended = await invoke('submit_overview', body);
  assert.deepEqual(amended.proposalIds, draft.proposalIds);
  assert.equal(amended.bodyUnchanged, true);
});

test('事项按分项去重并支持跨分词的业务名称和不同分项的同名事项', () => {
  const groups = [
    { section: '商城', topic: '绑卡入口', claimIds: ['link'] },
    { section: '商城', topic: '买家服务', claimIds: ['link', 'after'] },
    { section: '履约', topic: '买家服务', claimIds: ['returns'] },
  ];
  const records = [
    { id: 'link', name: '商城内绑卡计划' },
    { id: 'after', name: '支付帮助' },
    { id: 'returns', name: '延长退货期' },
  ];
  assert.deepEqual(topicSections(groups)[0], { section: '商城', topicCount: 2, claimCount: 2 });
  assert.deepEqual([...matchingTopicIds(groups, '履约', '买家服务')], ['returns']);
  assert.equal(findTopics(groups, '买的东西能退货吗', records)[0].section, '履约');
  assert.equal(findTopics(groups, '商城里能点进去绑卡了吗', records)[0].topic, '绑卡入口');
  assert.deepEqual(findTopics(groups, '月球氦矿', records), []);
});

test('综述按业务事项覆盖全部可用知识，仅补日常明细时保持原正文版本', async t => {
  const { store, repo, topic, evidence, command } = setup(t);
  const fact = {
    id: 'a-market',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '本届适用地区',
    text: '活动在美国开展。',
    evidence,
  };
  command({
    action: 'batch',
    ontologyId: 'ops',
    records: [topic, fact, { ...fact, id: 'b-date', name: '活动日期', text: '活动在十一月开展。' }],
  });
  store.setPublicationPolicy('ops', true, true);
  const agent = new KnowledgeAgent(store, {}, { codeRoot, automatic: false });
  agent.pump = () => {};
  const start = (requestId, since) => {
    const run = agent.create({
      ontologyId: 'ops',
      taskType: 'overview',
      sourceIds: [],
      previewOnly: true,
      requestId,
    });
    repo.updateRun(run.id, {
      status: 'running',
      overviewSince: since,
      baseRecords: [store.snapshot.records.find(r => r.id === 'ops')],
    });
    return run;
  };
  const section = 'HSA/FSA',
    matter = '活动适用范围';
  const assign = (run, numbers) =>
    agent.invoke(run.id, 'save_overview_topics', { groups: [{ section, topic: matter, numbers }] });
  const submit = run =>
    agent.invoke(run.id, 'submit_overview', {
      opening: '本体收录了当前活动的适用范围和时间。',
      sections: [{ section, introduction: '本届美国活动收录了地区和日期，范围见 [[1]]。' }],
      reason: '对照业务事项',
    });
  const approve = (run, id) => {
    const p = JSON.parse(
      store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload
    );
    const work = repo.getRun(run.id);
    repo.updateRun(run.id, {
      status: 'completed',
      threadId: 'writer',
      qualityReview: {
        verdict: 'passed',
        threadId: 'reviewer',
        routingVersion: 1,
        clearedProposalIds: [id],
        proposalHashes: { [id]: proposalHash(p) },
        overviewAudit: {
          hash: topicAuditHash(work.overviewInventoryVersion, work.overviewTopicWork),
        },
      },
    });
    return () =>
      command({
        action: 'publishReviewed',
        ontologyId: 'ops',
        proposals: [{ id, expectedHash: sha(canonical(p)) }],
      });
  };
  const catalog = (args = {}) => store.readContext('ops', { section: 'topics', ...args });
  const detail = (args = {}) =>
    store.readContext('ops', { section: 'claims', topicSection: section, topic: matter, ...args });
  const first = start('matter-baseline');
  await assert.rejects(assign(first, [1]), /先用/);
  const pendingPage = await agent.invoke(first.id, 'read_overview_knowledge', {
    view: 'pending',
    offset: 12,
  });
  assert.equal(pendingPage.items.length, 2);
  assert.equal(pendingPage.requiredUnread, 0);
  assert.equal(pendingPage.nextOffset, null);
  const savedPage = await assign(first, [1]);
  assert.equal(savedPage.readyForBody, false);
  assert.deepEqual(savedPage.nextNumbers, [2]);
  const sections = await agent.invoke(first.id, 'read_overview_knowledge', { view: 'sections' });
  assert.deepEqual(sections.items, [{ section, count: 1, examples: [1] }]);
  await assert.rejects(submit(first), /尚有 1 条/);
  await assign(first, [2]);
  const firstDraft = await submit(first);
  assert.equal(store.overviewDocument('ops'), null);
  assert.equal(store.overviewAwaitingConfirmation('ops'), true);
  repo.updateRun(first.id, {
    status: 'partial',
    repairRound: 2,
    qualityReview: { verdict: 'changes_requested' },
  });
  const resumed = await agent.control(first.id, {
    action: 'continue',
    reviewOnly: true,
    instruction: '补完原候选的语义核验',
  });
  assert.equal(resumed.reviewReady, true);
  assert.equal(resumed.repairRound, 2);
  assert.equal(resumed.id, first.id);
  repo.updateRun(first.id, { status: 'running' });
  const firstId = firstDraft.proposalIds[0];
  approve(first, firstId);
  assert.equal(catalog().catalog.available, false);
  assert.equal(detail().total, 0);
  command({
    action: 'review',
    proposalId: firstId,
    decision: 'accepted',
    reason: '确认对照稿及已审归属',
  });
  assert.deepEqual(catalog().items, [{ section, topicCount: 1, claimCount: 2 }]);
  assert.equal(catalog({ query: '想知道这届活动日期大概在哪个月' }).items[0].topic, matter);
  assert.deepEqual(catalog({ topicSection: section }).items, [
    { section, topic: matter, claimCount: 2 },
  ]);
  assert.deepEqual(
    detail()
      .items.map(c => c.id)
      .sort(),
    ['a-market', 'b-date']
  );
  assert.equal(detail({ topic: '另一事项' }).total, 0);
  assert.equal(detail({ objectId: '其他对象' }).total, 0);
  assert.deepEqual(store.workspacePage('ops', 'guide').topicSections, catalog().items);
  assert.equal(store.workspacePage('ops', 'knowledge').topicCatalog.info.indexedClaims, 2);
  const legacy = structuredClone(store.snapshot.records.find(r => r.id === 'ops'));
  delete legacy.overviewMeta.topicIndex;
  assert.equal(
    publishedTopicCatalog(
      store.db,
      legacy,
      assessedClaims(store, { ontologyId: 'ops', projectId: 'all', includeAll: true })
    ).info.indexedClaims,
    2
  );
  command({
    action: 'upsert',
    record: { id: 'ops', kind: 'ontology', body: '补充知识查证的方法。' },
  });
  assert.equal(detail().total, 2);
  const baseline = store.overviewDocument('ops');
  assert.match(baseline.body, /## HSA\/FSA/);
  assert.doesNotMatch(baseline.body, /b-date|业务归属|[？?]/);
  assert.ok(!store.snapshot.records.find(r => r.id === 'ops').overviewTopicWork);
  assert.equal(priorTopics(store.db, first.id)[0].claimIds.length, 2);
  command({ action: 'upsert', record: { ...fact, id: 'c-daily', name: '新增一天的活动记录' } });
  assert.equal(catalog().catalog.unindexedClaims, 1);
  assert.equal(detail().total, 2);
  const second = start('matter-new-detail', first.publishedGeneration);
  const deltas = await agent.invoke(second.id, 'read_overview_knowledge', {
    view: 'full',
    changesOnly: true,
  });
  assert.deepEqual(
    deltas.items.map(c => c.id),
    ['c-daily']
  );
  await assign(second, [deltas.items[0].n]);
  const secondDraft = await submit(second);
  approve(second, secondDraft.proposalIds[0])();
  assert.equal(store.overviewDocument('ops').revision, baseline.revision);
  assert.equal(store.overviewDocument('ops').body, baseline.body);
  assert.equal(priorTopics(store.db, second.id)[0].claimIds.length, 3);
  assert.equal(detail().total, 3);
  assert.equal(catalog().catalog.unindexedClaims, 0);
  const third = start('matter-stale-preview', second.publishedGeneration);
  await agent.invoke(third.id, 'read_overview_knowledge', { view: 'full' });
  const thirdDraft = await submit(third);
  const publish = approve(third, thirdDraft.proposalIds[0]);
  command({ action: 'upsert', record: { ...fact, id: 'd-new', name: '候选审查后的新增知识' } });
  assert.throws(publish, /范围或业务归属与审查版本不同/);
  command({ action: 'upsert', record: { ...fact, text: '新版本涉及加拿大。' } });
  assert.equal(detail().total, 2);
  assert.equal(catalog().catalog.unindexedClaims, 2);
  assert.equal(
    store.readContext('ops', { section: 'claims', query: '加拿大', projectId: 'all' }).items[0].id,
    fact.id
  );
  command({
    action: 'upsert',
    record: { id: 'ops', kind: 'ontology', overview: '人工更新后的总览。' },
  });
  assert.equal(catalog().catalog.available, false);
});

test('综述对照稿依据全部可用知识，只有用户确认后才可作为正式问答读取', async t => {
  const { store, repo, topic, evidence, command } = setup(t);
  const market = {
    id: 'known-market',
    kind: 'claim',
    ontologyId: 'ops',
    objectId: topic.id,
    name: '活动地区',
    text: '活动范围为美国。',
    evidence,
  };
  const time = { ...market, id: 'known-time', name: '活动时间', text: '活动时间为十一月。' };
  command({ action: 'batch', ontologyId: 'ops', records: [topic, market, time] });
  store.setPublicationPolicy('ops', true, true);
  const agent = new KnowledgeAgent(store, {}, { codeRoot, automatic: false });
  agent.pump = () => {};
  const run = agent.create({
    ontologyId: 'ops',
    taskType: 'overview',
    sourceIds: [],
    previewOnly: true,
    requestId: 'preview-v6',
  });
  repo.updateRun(run.id, {
    contract: { ...run.contract, version: 6 },
    status: 'running',
    baseRecords: [store.snapshot.records.find(r => r.id === 'ops')],
  });
  const question = '活动在哪个市场、何时开展？',
    section = '活动档案 / 范围与日期';
  const update = group =>
    agent.invoke(run.id, 'save_overview_questions', { groups: [{ section, question, ...group }] });
  const submit = () =>
    agent.invoke(run.id, 'submit_overview', {
      opening: '活动档案说明当届的范围。',
      sections: [{ section }],
      reason: '供用户和当前版对照',
    });
  await assert.rejects(update({ numbers: [1], answer: '有据。[[1]]' }), /先用/);
  const seen = await agent.invoke(run.id, 'read_overview_knowledge', { view: 'full' });
  assert.deepEqual(
    seen.items.map(c => c.id),
    [market.id, time.id]
  );
  await update({ numbers: [1], answer: '本届覆盖美国。[[1]]' });
  await assert.rejects(submit(), /尚有 1 条/);
  await update({ numbers: [2], answer: '美国活动在十一月开展。市场见 [[1]]，月份见 [[2]]。' });
  const {
    proposalIds: [pid],
  } = await submit();
  assert.equal(store.overviewDocument('ops'), null);
  assert.equal(store.overviewAwaitingConfirmation('ops'), true);
  new ReviewedPublication(store, agent).sync('ops');
  assert.equal(store.publicationPolicy('ops').overview_run, null);
  const proposal = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(pid).payload
  );
  const draft = proposal.records[0];
  assert.deepEqual(draft.overviewQuestions[0].claimIds, [market.id, time.id]);
  assert.ok(proposal.baseHashes[time.id]);
  assert.deepEqual(
    store.automaticSelection(
      proposal,
      ['ops'],
      new Map(store.snapshot.records.map(r => [r.id, r]))
    ),
    []
  );
  assert.deepEqual(store.readContext('ops', { section: 'claims', question }).items, []);
  repo.updateRun(run.id, {
    status: 'completed',
    threadId: 'writer',
    qualityReview: {
      verdict: 'passed',
      threadId: 'reviewer',
      routingVersion: 1,
      clearedProposalIds: [pid],
      proposalHashes: { [pid]: proposalHash(proposal) },
    },
  });
  command({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id: pid, expectedHash: sha(canonical(proposal)) }],
  });
  assert.deepEqual(
    store
      .readContext('ops', { section: 'claims', question })
      .items.map(c => c.id)
      .sort(),
    [market.id, time.id]
  );
  assert.equal(store.overviewDocument('ops').humanModified, false);
  assert.equal(store.overviewAwaitingConfirmation('ops'), false);
  assert.equal(store.snapshot.records.find(r => r.id === 'ops').runId, run.id);
});

test('targeted decision review retains the frozen quote, table header, context and cited image only', () => {
  const blocks = Array.from({ length: 12 }, (_, i) => ({
    id: 'b' + i,
    type: 'sheet-row',
    token: 'table',
    sheet: 'page',
    row: i + 1,
  }));
  const version = {
    id: 'doc',
    snapshotId: 'frozen',
    blockIds: blocks.map(b => b.id).filter(id => id !== 'b7'),
    imageIds: ['target', 'other'],
  };
  const versions = decisionVersions(
    { readSnapshot: () => ({ blocks }) },
    [version, { ...version, id: 'unrelated' }],
    [
      { sourceId: 'doc', snapshotId: 'frozen', blockId: 'b6' },
      { sourceId: 'doc', snapshotId: 'frozen', imageId: 'target' },
    ]
  );
  assert.deepEqual(versions, [{ ...version, blockIds: ['b0', 'b5', 'b6'], imageIds: ['target'] }]);
  assert.equal(version.imageIds.length, 2);
});

test('one versioned business answer creates one scoped follow-up per affected task, including retry', t => {
  const { store, repo, source, evidence, topic, command } = setup(t);
  const agent = { store, repo, pump() {}, reviewDecision: KnowledgeAgent.prototype.reviewDecision };
  new ReviewedPublication(store, agent).configure('ops', true, store.publication().generation);
  const parents = [];
  for (const suffix of ['a', 'b']) {
    const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc'] });
    repo.read(run.id, 'doc', source.snapshotId, 'block', ['b']);
    const record = { ...topic, id: 'topic-' + suffix, name: '主题 ' + suffix };
    const {
      proposalIds: [id],
    } = command({ action: 'batch', records: [record] }, { actor: 'agent', runId: run.id });
    const p = JSON.parse(
      store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload
    );
    const review = {
      verdict: 'needs_human',
      routingVersion: 1,
      threadId: 'review-' + suffix,
      fingerprint: 'signed-' + suffix,
      proposalHashes: { [id]: proposalHash(p) },
      findings: [
        {
          severity: 'needs_human',
          description: '确认适用范围',
          identity: { subject: '活动', scope: '美国', period: '十一月', issue: '适用范围' },
          proposalIds: [id],
          recordIds: [record.id],
        },
      ],
    };
    repo.updateRun(run.id, { status: 'reading' });
    repo.updateRun(run.id, { status: 'running' });
    repo.updateRun(run.id, {
      status: 'partial',
      qualityReview: review,
      sourceVersions: [{ id: 'doc', snapshotId: source.snapshotId, blockIds: ['b'], imageIds: [] }],
    });
    parents.push(run.id);
  }
  const work = store.bootstrap('ops').reviewWork;
  assert.equal(work.questionGroups.length, 1);
  const group = work.questionGroups[0],
    input = {
      id: group.id,
      version: group.version,
      ontologyId: 'ops',
      answer: '按十一月美国范围处理',
    };
  assert.throws(() => answerGroup(agent, { ...input, version: 'stale' }), /已更新/);
  assert.ok(parents.every(id => !repo.getRun(id).reviewDecisions?.length));
  const saved = answerGroup(agent, input);
  assert.equal(saved.followups.length, 2);
  for (const child of saved.followups) {
    const run = repo.getRun(child);
    assert.equal(run.decisionTargets.length, 1);
    assert.equal(run.reviewReady, false);
    assert.ok(parents.includes(run.decisionParent));
  }
  assert.deepEqual(answerGroup(agent, input), saved);
  assert.equal(store.bootstrap('ops').reviewWork.questionGroups.length, 0);
  assert.throws(() => answerGroup(agent, { ...input, answer: '另一个答复' }), /其他答复/);
});
