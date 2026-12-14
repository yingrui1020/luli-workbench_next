import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';

import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import {
  ReviewedPublication,
  changedOverviewIds,
} from '../../src/workbench/knowledge/reviewed-publication.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import {
  businessContext,
  scheduleBusinessUpdates,
} from '../../src/workbench/knowledge/business-scope.mjs';
import { OntologyExtraction } from '../../src/workbench/knowledge/ontology-extraction.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { BoundedCache } from '../../src/shared/bounded-cache.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import {
  proposalHash,
  recordReviewProofs,
  approvedRecords,
} from '../../src/workbench/agents/agent-review-flow.mjs';
import { directoryPolicyVersion } from '../../src/people/organization-scope.mjs';
import {
  overviewInventory,
  overviewEdition,
} from '../../src/workbench/knowledge/overview-questions.mjs';
import { topicAuditHash } from '../../src/workbench/knowledge/overview-topics.mjs';
import { assessedClaims } from '../../src/workbench/knowledge/ontology-governance.mjs';
import { organizeWithCodex } from '../../src/materials/organization/material-organizer-agent.mjs';
import { OrganizationRosterAgent } from '../../src/people/organization-roster-agent.mjs';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { sha, canonical } from '../../src/workbench/knowledge/store.mjs';

function createLocalFixture(t, { manual = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-pub-unblock-'));
  const store = new KnowledgeStore(root);
  const repo = new AgentRepository(store, { recover: false });
  t.after(() => store.close());

  const mutate = (input, ctx) =>
    store.mutate(
      {
        operationId: randomUUID(),
        expectedGeneration: store.publication().generation,
        ...input,
      },
      ctx
    );

  mutate({
    action: 'upsert',
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '纸灯展业务',
      body: '记录纸灯展场馆开放、入口标牌与安全巡检规则。',
      ...(manual ? { constructionMode: 'manual' } : {}),
    },
  });

  const pngAsset = 'a'.repeat(64) + '.png';
  const source = store.saveSource(
    {
      id: 'doc-lantern',
      ontologyId: 'ops',
      kind: 'document',
      title: '纸灯展执行手册',
      url: 'https://example.larkoffice.com/docx/LanternGuide',
    },
    {
      source: { id: 'doc-lantern', kind: 'document', title: '纸灯展执行手册' },
      blocks: [
        {
          id: 'b1',
          type: 'paragraph',
          text: '纸灯展东入口首轮验收采用圆形标牌，入场开放时间为每日十点，安全巡检每两小时一次，夜间灯光十一点关闭。',
        },
        {
          id: 'b2',
          type: 'paragraph',
          text: '纸灯展西入口设临时服务台，志愿者值守排班按上午与下午两班轮换。',
        },
      ],
      media: [{ id: 'img-1', asset: pngAsset, mime: 'image/png' }],
      people: [],
    }
  );
  if (manual) {
    mutate({ action: 'setOntologySources', ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  }
  const evidence = [
    {
      sourceId: 'doc-lantern',
      snapshotId: source.snapshotId,
      blockId: 'b1',
      quote: '纸灯展东入口首轮验收采用圆形标牌',
    },
  ];
  return { root, store, repo, mutate, source, evidence, pngAsset };
}

test('1.1 & 1.2: 跨轮提炼不滚雪球成巨型提案，外部对象无害增量更新不触发连坐 targetChanged', t => {
  const { store, repo, mutate, source, evidence } = createLocalFixture(t);
  const runA = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  const runB = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  repo.read(runA.id, 'doc-lantern', source.snapshotId, 'block', ['b1', 'b2']);
  repo.read(runB.id, 'doc-lantern', source.snapshotId, 'block', ['b1', 'b2']);

  const activity = {
    id: 'act-lantern',
    kind: 'concept',
    ontologyId: 'ops',
    name: '纸灯展',
    fields: { category: '展会' },
    aliases: [],
    evidence,
  };

  // Run A first creates unpublished draft object + claim-1, then submits claim-2 and claim-3 in later turns.
  const sub1 = mutate(
    {
      action: 'batch',
      records: [
        activity,
        {
          id: 'claim-1',
          kind: 'claim',
          ontologyId: 'ops',
          name: '东入口标牌样式',
          objectId: 'act-lantern',
          text: '纸灯展东入口首轮验收采用圆形标牌。',
          evidence,
        },
      ],
      reason: '首轮提炼',
    },
    { actor: 'agent', runId: runA.id }
  );
  const sub2 = mutate(
    {
      action: 'batch',
      records: [
        {
          id: 'claim-2',
          kind: 'claim',
          ontologyId: 'ops',
          name: '入场开放时间',
          objectId: 'act-lantern',
          text: '入场开放时间为每日十点。',
          evidence: [{ ...evidence[0], quote: '入场开放时间为每日十点' }],
        },
        {
          id: 'claim-3',
          kind: 'claim',
          ontologyId: 'ops',
          name: '安全巡检频次',
          objectId: 'act-lantern',
          text: '安全巡检每两小时一次。',
          evidence: [{ ...evidence[0], quote: '安全巡检每两小时一次' }],
        },
      ],
      reason: '次轮提炼',
    },
    { actor: 'agent', runId: runA.id }
  );

  // Must NOT snowball sub1 and sub2 into a single 4-record mega-proposal!
  assert.equal(sub1.proposalIds.length, 1);
  assert.equal(sub2.proposalIds.length, 2);
  const pendingAfterRunA = store
    .reviewWorkspace('ops', { pendingOnly: true })
    .proposals.filter(p => p.runId === runA.id);
  assert.equal(pendingAfterRunA.length, 3);

  // Publish act-lantern first, then simulate concurrent Lane B drafting a claim against published act-lantern.
  mutate({ action: 'upsert', record: activity });

  const laneBSub = mutate(
    {
      action: 'batch',
      records: [
        {
          id: 'claim-west-desk',
          kind: 'claim',
          ontologyId: 'ops',
          name: '西入口服务台安排',
          objectId: 'act-lantern',
          scope: { label: '西入口', activityObjectId: 'act-lantern' },
          text: '纸灯展西入口设临时服务台。',
          evidence: [
            {
              sourceId: 'doc-lantern',
              snapshotId: source.snapshotId,
              blockId: 'b2',
              quote: '纸灯展西入口设临时服务台',
            },
          ],
        },
      ],
      reason: '并发车道提炼西入口',
    },
    { actor: 'agent', runId: runB.id }
  );
  const laneBPropId = laneBSub.proposalIds[0];

  // Now another task appends aliases and new evidence to act-lantern (harmless incremental update!).
  mutate({
    action: 'upsert',
    record: {
      ...store.snapshot.records.find(r => r.id === 'act-lantern'),
      aliases: ['秋季纸灯展'],
      evidence: [
        ...evidence,
        {
          sourceId: 'doc-lantern',
          snapshotId: source.snapshotId,
          blockId: 'b2',
          quote: '志愿者值守排班按上午与下午两班轮换',
        },
      ],
    },
  });

  const history = store.history.bind(store);
  let lookups = 0;
  store.history = id => {
    lookups++;
    return history(id);
  };
  const wsAfterHarmless = store.reviewWorkspace('ops', { pendingOnly: true });
  const firstReads = lookups;
  assert.ok(firstReads > 0);
  store.reviewWorkspace('ops');
  assert.equal(lookups, firstReads);
  const laneBProp = wsAfterHarmless.proposals.find(p => p.id === laneBPropId);
  assert.equal(laneBProp.targetChanged, false);
  assert.deepEqual(laneBProp.changedReferences, []);

  // If act-lantern's core body IS rewritten incompatibly, targetChanged still triggers as expected.
  mutate({
    action: 'upsert',
    record: {
      ...store.snapshot.records.find(r => r.id === 'act-lantern'),
      body: '人工重新界定了纸灯展的整体章程与排除范围。',
    },
  });
  const wsAfterBodyRewrite = store.reviewWorkspace('ops', { pendingOnly: true });
  assert.ok(lookups > firstReads);
  assert.equal(wsAfterBodyRewrite.proposals.find(p => p.id === laneBPropId).targetChanged, true);
});

test('1.3 & 1.4: 部分发布保留残余记录过审凭证（含后续局部返工），支持陈旧草稿归档与一键刷新基线', t => {
  const { store, repo, mutate, source, evidence } = createLocalFixture(t);
  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  repo.read(run.id, 'doc-lantern', source.snapshotId, 'block', ['b1', 'b2']);

  const obj = {
    id: 'act-lantern',
    kind: 'concept',
    ontologyId: 'ops',
    name: '纸灯展',
    fields: {},
    evidence,
  };
  const autoFact = {
    id: 'claim-auto',
    kind: 'claim',
    ontologyId: 'ops',
    name: '开放时间',
    objectId: obj.id,
    text: '入场开放时间为每日十点。',
    evidence: [{ ...evidence[0], quote: '入场开放时间为每日十点' }],
  };
  const manualHeld = {
    id: 'claim-held',
    kind: 'claim',
    ontologyId: 'ops',
    name: '熄灯时间待确认范围',
    objectId: obj.id,
    text: '夜间灯光十一点关闭。',
    scopeUncertain: true,
    evidence: [{ ...evidence[0], quote: '夜间灯光十一点关闭' }],
  };
  const needsFix = {
    id: 'claim-fix',
    kind: 'claim',
    ontologyId: 'ops',
    name: '巡检频次',
    objectId: obj.id,
    text: '安全巡检每两小时一次。',
    evidence: [{ ...evidence[0], quote: '安全巡检每两小时一次' }],
  };

  const created = mutate(
    {
      action: 'batch',
      records: [obj, autoFact, manualHeld, needsFix],
      reason: '同批提炼对象与三条知识',
    },
    { actor: 'agent', runId: run.id }
  );
  const propId = created.proposalIds[0];
  const rawProp = () =>
    JSON.parse(store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(propId).payload);

  const initialProp = rawProp();
  repo.updateRun(run.id, { status: 'reading' });
  repo.updateRun(run.id, {
    status: 'running',
    threadId: 'exec-thread',
    sourceVersions: [{ id: 'doc-lantern', snapshotId: source.snapshotId }],
  });
  repo.updateRun(run.id, {
    status: 'partial',
    qualityReview: {
      directoryPolicy: directoryPolicyVersion,
      verdict: 'needs_human',
      routingVersion: 1,
      threadId: 'review-thread',
      proposalHashes: { [propId]: proposalHash(initialProp) },
      clearedRecords: [{ proposalId: propId, recordIds: [obj.id, autoFact.id, manualHeld.id] }],
      findings: [
        {
          severity: 'needs_human',
          description: '请确认夜间巡检是否也按两小时执行？',
          proposalIds: [propId],
          recordIds: [needsFix.id],
        },
      ],
    },
  });

  // Enable auto-publish: auto-publishes [obj, autoFact], leaving [manualHeld, needsFix] in residual.
  store.setPublicationPolicy('ops', true, false);
  const agentStub = { repo, create: (i, o) => repo.createRun(i, o), pump() {} };
  const pub = new ReviewedPublication(store, agentStub);
  pub.sync('ops');

  assert.ok(store.snapshot.records.some(r => r.id === obj.id));
  assert.ok(store.snapshot.records.some(r => r.id === autoFact.id));
  assert.ok(!store.snapshot.records.some(r => r.id === manualHeld.id));

  // Residual must keep manualHeld approved, even after repairCandidate modifies needsFix!
  const residualBeforeRepair = rawProp();
  store.repairCandidate(
    repo.getRun(run.id),
    {
      proposalId: propId,
      expectedHash: proposalHash(residualBeforeRepair),
      patches: [{ id: needsFix.id, text: '日间安全巡检每两小时一次。' }],
      reason: '收窄为日间范围',
    },
    'op-repair-after-split'
  );
  const updatedRun = repo.getRun(run.id);
  const residualAfterRepair = rawProp();
  assert.deepEqual(approvedRecords(residualAfterRepair, updatedRun.qualityReview), [manualHeld.id]);

  // Now test refreshProposalBases when human edits obj.body causing targetChanged on residualAfterRepair.
  mutate({
    action: 'upsert',
    record: { ...store.snapshot.records.find(r => r.id === obj.id), body: '补充展会主说明。' },
  });
  assert.equal(
    store.reviewWorkspace('ops', { pendingOnly: true }).proposals.find(p => p.id === propId)
      .targetChanged,
    true
  );
  const refreshed = store.refreshProposalBases('ops', propId);
  assert.equal(refreshed.targetChanged, false);
  assert.deepEqual(refreshed.readyRecords, [manualHeld.id]);

  // Human can immediately one-click publish manualHeld using refreshed.expectedHash!
  mutate({
    action: 'publishReviewed',
    ontologyId: 'ops',
    proposals: [{ id: propId, expectedHash: refreshed.expectedHash, recordIds: [manualHeld.id] }],
  });
  assert.ok(store.snapshot.records.some(r => r.id === manualHeld.id));

  // Test archiveStaleProposals (automatic scan + explicit proposalIds).
  const stoppedRun = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  const waitingRun = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  const keptWaitingRun = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  for (const r of [stoppedRun, waitingRun, keptWaitingRun]) {
    repo.read(r.id, 'doc-lantern', source.snapshotId, 'block', ['b2']);
    mutate(
      {
        action: 'batch',
        records: [
          {
            id: 'draft-' + r.id.slice(0, 8),
            kind: 'claim',
            ontologyId: 'ops',
            name: '草稿-' + r.id.slice(0, 6),
            objectId: obj.id,
            text: '志愿者值守排班按上午与下午两班轮换。',
            evidence: [
              {
                sourceId: 'doc-lantern',
                snapshotId: source.snapshotId,
                blockId: 'b2',
                quote: '志愿者值守排班按上午与下午两班轮换',
              },
            ],
          },
        ],
        reason: '未完结草稿',
      },
      { actor: 'agent', runId: r.id }
    );
  }
  repo.updateRun(stoppedRun.id, { status: 'stopped' });
  repo.updateRun(waitingRun.id, { status: 'waiting' });
  repo.updateRun(keptWaitingRun.id, { status: 'waiting' });

  const autoArchived = store.archiveStaleProposals('ops', { keepRunIds: [keptWaitingRun.id] });
  assert.equal(autoArchived.archivedCount, 2);
  const remainingPending = store.reviewWorkspace('ops', { pendingOnly: true }).proposals;
  const keptDraft = remainingPending.find(p => p.runId === keptWaitingRun.id);
  assert.ok(keptDraft);

  const manualArchived = store.archiveStaleProposals('ops', { proposalIds: [keptDraft.id] });
  assert.equal(manualArchived.archivedCount, 1);
  const dismissedPayload = JSON.parse(
    store.db.prepare('SELECT payload,state FROM proposals WHERE id=?').get(keptDraft.id).payload
  );
  assert.equal(dismissedPayload.dismissedReason, '人工清理未完结草稿');
});

test('综述续审仅容许纯新增，原条目修订、停用、缺失或预览不得借用历史审查', () => {
  const claim = id => ({ id, version: 1, usable: true, answerPolicy: 'usable' });
  const original = [claim('b'), claim('c')];
  const edition = {
    inventory: overviewInventory(original).version,
    groups: [{ claimIds: ['b', 'c'] }],
    publishedGeneration: 1,
  };
  const extra = [claim('a'), claim('d')];
  const all = overviewInventory([...original, ...extra]);
  assert.deepEqual(overviewEdition(all, edition), overviewInventory(original));
  for (const patch of [{ version: 2 }, { usable: false }, { answerPolicy: 'qualified' }])
    assert.equal(
      overviewEdition(
        overviewInventory([{ ...original[0], ...patch }, original[1], ...extra]),
        edition
      ),
      null
    );
  assert.equal(overviewEdition(overviewInventory([original[0], ...extra]), edition), null);
  for (const patch of [
    { previewOnly: true },
    { publishedGeneration: null },
    { groups: [{ claimIds: ['c'] }] },
    { groups: [{ claimIds: ['b', 'c', 'missing'] }] },
  ])
    assert.equal(overviewEdition(all, { ...edition, ...patch }), null);
});

test('2.1: 自动发布瞬态异常不锁死签名、拓扑排序保障二分降级重试、在途提炼防综述风暴与综述新增知识容忍', t =>
  verifyOverviewCatchup(t, false));
test('待定修订撤销后原知识恢复可用，续审保持原编号，发布后增量补审', t =>
  verifyOverviewCatchup(t, true));

test('持续提炼时首条未处理的发布最多等待一小时，重启和后续变化不会重新计时', t => {
  const { store, repo, mutate, evidence } = createLocalFixture(t);
  store.setPublicationPolicy('ops', true, true);
  const agent = { repo, create: (i, o) => repo.createRun(i, o), pump() {} };
  const start = Date.parse('2026-02-08T12:00:00Z');
  let now = start;
  const schedule = () =>
    new ReviewedPublication(store, agent, { clock: () => now, overviewCooldownMs: 180000 });
  const job = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  mutate({
    action: 'upsert',
    record: { id: 'entrance', kind: 'concept', ontologyId: 'ops', name: '东入口' },
  });
  const publish = id => {
    mutate({
      action: 'upsert',
      record: {
        id,
        kind: 'claim',
        ontologyId: 'ops',
        objectId: 'entrance',
        name: id,
        text: '东入口使用圆形标牌。',
        evidence,
      },
    });
    store.db
      .prepare('UPDATE audit SET created_at=? WHERE generation=?')
      .run(new Date(now).toISOString(), store.publication().generation);
  };
  const policy = () => store.publicationPolicy('ops');
  publish('one');
  const first = schedule();
  first.sync('ops');
  now += 59 * 60000;
  first.sync('ops');
  assert.equal(policy().overview_run, null);
  publish('two');
  const second = schedule();
  second.sync('ops');
  assert.equal(policy().overview_run, null);
  now += 60000;
  second.sync('ops');
  const overview = policy().overview_run;
  assert.ok(overview);
  assert.equal(policy().scheduled, policy().dirty);
  assert.equal(repo.nextRun().id, overview);
  assert.equal(repo.nextRun([overview]).id, job.id);
  publish('three');
  now += 65 * 60000;
  second.sync('ops');
  assert.equal(policy().overview_run, overview);
  assert.ok(policy().scheduled < policy().dirty);
  assert.equal(second.triggerOverview('ops', { batchId: 'overlap' }), overview);
  repo.updateRun(overview, { status: 'running' });
  repo.updateRun(overview, { status: 'completed' });
  second.sync('ops');
  const next = policy().overview_run;
  assert.notEqual(next, overview);
  assert.equal(policy().scheduled, policy().dirty);
  repo.updateRun(next, { status: 'running' });
  repo.updateRun(next, { status: 'completed' });
  assert.equal(second.triggerOverview('ops', { batchId: 'finished' }), null);
  assert.equal(policy().overview_run, next);
  repo.updateRun(job.id, { status: 'stopped' });
  publish('four');
  second.sync('ops');
  assert.equal(policy().overview_run, next);
  now += 180000;
  second.sync('ops');
  assert.notEqual(policy().overview_run, next);
});

test('综述撰写期间单纯新增不换序号，已有知识改版只补读受影响条目', t => {
  const { store, repo, mutate, evidence } = createLocalFixture(t);
  store.setPublicationPolicy('ops', true, true);
  mutate({
    action: 'upsert',
    record: { id: 'east', kind: 'concept', ontologyId: 'ops', name: '东入口' },
  });
  const publish = id =>
    mutate({
      action: 'upsert',
      record: {
        id,
        kind: 'claim',
        ontologyId: 'ops',
        objectId: 'east',
        name: id,
        text: '东入口使用圆形标牌。',
        evidence,
      },
    });
  publish('b');
  publish('c');
  const pub = new ReviewedPublication(store, {
    repo,
    create: (i, o) => repo.createRun(i, o),
    pump() {},
  });
  pub.sync('ops');
  const id = store.publicationPolicy('ops').overview_run;
  repo.updateRun(id, { status: 'running' });
  const inventory = () =>
    KnowledgeAgent.prototype.overviewCorpus.call({ store, repo }, repo.getRun(id));
  const original = inventory();
  assert.deepEqual(
    original.items.map(c => c.id),
    ['b', 'c']
  );
  repo.read(id, 'overview', original.version, 'claim', ['b', 'c']);
  repo.updateRun(id, {
    overviewTopicWork: [{ section: '场馆', topic: '标牌', claimIds: ['b', 'c'] }],
  });
  publish('a');
  repo.updateRun(id, { status: 'interrupted' });
  pub.sync('ops');
  assert.equal(store.publicationPolicy('ops').overview_run, id);
  assert.equal(repo.getRun(id).status, 'queued');
  repo.updateRun(id, { status: 'running' });
  assert.equal(inventory().version, original.version);
  mutate({ action: 'upsert', record: { id: 'c', name: '东入口圆形标牌' } });
  const refreshed = inventory();
  assert.notEqual(refreshed.version, original.version);
  assert.deepEqual(
    refreshed.items.map(c => c.id),
    ['a', 'b', 'c']
  );
  assert.deepEqual(repo.readIds(id, 'overview', refreshed.version, 'claim'), ['b']);
  assert.deepEqual(repo.getRun(id).overviewTopicWork[0].claimIds, ['b']);
  assert.equal(repo.getRun(id).overviewInputGeneration, store.publication().generation);
  assert.ok(store.publicationPolicy('ops').scheduled < store.publicationPolicy('ops').dirty);
});

function verifyOverviewCatchup(t, restore) {
  const { store, repo, mutate, source, evidence } = createLocalFixture(t);
  store.setPublicationPolicy('ops', true, true);
  const agentStub = { repo, create: (i, o) => repo.createRun(i, o), pump() {} };
  const pub = new ReviewedPublication(store, agentStub);

  const run = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  repo.read(run.id, 'doc-lantern', source.snapshotId, 'block', ['b1', 'b2']);

  // Create claim & relation proposals BEFORE object proposals in insertion order to test topological sorting + binary fallback.
  const objA = {
    id: 'obj-east',
    kind: 'concept',
    ontologyId: 'ops',
    name: '东入口',
    fields: {},
    evidence,
  };
  const objB = {
    id: 'obj-west',
    kind: 'concept',
    ontologyId: 'ops',
    name: '西入口',
    fields: {},
    evidence: [
      {
        sourceId: 'doc-lantern',
        snapshotId: source.snapshotId,
        blockId: 'b2',
        quote: '纸灯展西入口设临时服务台',
      },
    ],
  };
  // Insert objects and claims/relations as distinct pending proposals to test topological sorting + binary fallback!
  const runObj = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  repo.read(runObj.id, 'doc-lantern', source.snapshotId, 'block', ['b1', 'b2']);
  const pObjectWithSeedClaim = mutate(
    {
      action: 'batch',
      records: [
        objA,
        {
          id: 'claim-east-hours',
          kind: 'claim',
          ontologyId: 'ops',
          name: '东入口开放时间',
          objectId: 'obj-east',
          text: '入场开放时间为每日十点。',
          evidence: [{ ...evidence[0], quote: '入场开放时间为每日十点' }],
        },
      ],
      reason: '东入口对象与开放时间',
    },
    { actor: 'agent', runId: runObj.id }
  ).proposalIds;
  const pObjectWest = mutate(
    {
      action: 'batch',
      records: [
        objB,
        {
          id: 'claim-west-shift',
          kind: 'claim',
          ontologyId: 'ops',
          name: '西入口排班',
          objectId: 'obj-west',
          text: '志愿者值守排班按上午与下午两班轮换。',
          evidence: [
            {
              sourceId: 'doc-lantern',
              snapshotId: source.snapshotId,
              blockId: 'b2',
              quote: '志愿者值守排班按上午与下午两班轮换',
            },
          ],
        },
      ],
      reason: '西入口对象与排班',
    },
    { actor: 'agent', runId: runObj.id }
  ).proposalIds;
  const pObjects = [...pObjectWithSeedClaim, ...pObjectWest];

  const pClaim = mutate(
    {
      action: 'batch',
      records: [
        {
          id: 'claim-east-sign',
          kind: 'claim',
          ontologyId: 'ops',
          name: '东入口标牌',
          objectId: 'obj-east',
          text: '纸灯展东入口首轮验收采用圆形标牌。',
          evidence,
        },
        {
          id: 'rel-east-west',
          kind: 'claim',
          claimType: 'relation',
          relationType: 'related',
          ontologyId: 'ops',
          name: '东西入口联动',
          fromId: 'obj-east',
          toId: 'obj-west',
          text: '东入口与西入口同步开放。',
          evidence,
        },
      ],
      reason: '入口规则与关系',
    },
    { actor: 'agent', runId: runObj.id }
  ).proposalIds;

  // Verify topological order explicitly puts object-creating proposals before dependent claim and relation proposals even when reversed!
  const reversedChoices = [...pClaim, ...pObjects].map(id => {
    const p = JSON.parse(
      store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload
    );
    return { id, expectedHash: sha(canonical(p)), recordIds: p.records.map(r => r.id) };
  });
  const sortedChoices = store.orderPublicationChoices('ops', reversedChoices);
  assert.deepEqual(
    sortedChoices
      .slice(0, 2)
      .map(c => c.id)
      .sort(),
    [...pObjects].sort()
  );

  const badRun = repo.createRun({ ontologyId: 'ops', sourceIds: ['doc-lantern'] });
  const badPropId = badRun.id;

  const allRunObjIds = [...pObjects, ...pClaim];
  const hashes = Object.fromEntries(
    allRunObjIds.map(id => [
      id,
      proposalHash(
        JSON.parse(store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(id).payload)
      ),
    ])
  );
  repo.updateRun(runObj.id, { status: 'running', threadId: 'writer-1' });
  repo.updateRun(runObj.id, {
    status: 'completed',
    qualityReview: {
      directoryPolicy: directoryPolicyVersion,
      verdict: 'passed',
      routingVersion: 1,
      threadId: 'reviewer-1',
      proposalHashes: hashes,
    },
  });

  // 1) Simulate transient exception during sync(), AND reverse + poison one choice on retry to exercise real binary-split fallback!
  const origPlan = store.automaticPublicationPlan.bind(store);
  let phase = 0;
  store.automaticPublicationPlan = (...args) => {
    phase++;
    if (phase === 1) throw new Error('transient sqlite busy');
    const valid = origPlan(...args);
    if (phase === 2) {
      // Return reversed order plus a faulty choice at the end to force binary-split retry in sync()!
      return [
        ...valid.slice().reverse(),
        { id: 'missing-proposal', expectedHash: 'deadbeef', recordIds: ['x'] },
      ];
    }
    return valid;
  };
  pub.tick();
  assert.match(store.publicationPolicy('ops').error, /transient sqlite busy/);

  // Keep an in-flight extraction run (`run` is still 'queued') while next tick retries!
  // Phase 2 returns reversed choices + 1 faulty choice: sync() topologically sorts objects ahead of claims/relations,
  // binary-splits around the faulty choice, publishes all 4 valid proposals without dangling-object error,
  // AND does NOT lock signature while error is non-null!
  pub.tick();
  assert.ok(store.snapshot.records.some(r => r.id === 'obj-east'));
  assert.ok(store.snapshot.records.some(r => r.id === 'obj-west'));
  assert.ok(store.snapshot.records.some(r => r.id === 'claim-east-sign'));
  assert.ok(store.snapshot.records.some(r => r.id === 'rel-east-west'));
  assert.equal(store.publicationPolicy('ops').overview_run, null);

  // Phase 3 (next tick without faulty choice) clears the transient error because signature was NOT locked on error!
  pub.tick();
  assert.equal(store.publicationPolicy('ops').error, null);
  assert.equal(store.publicationPolicy('ops').overview_run, null);

  // Once the in-flight extraction run finishes (stopped/completed), sync triggers exactly 1 overview!
  repo.updateRun(run.id, { status: 'stopped' });
  repo.updateRun(badRun.id, { status: 'stopped' });
  pub.tick();
  const overviewRunId = store.publicationPolicy('ops').overview_run;
  assert.ok(overviewRunId);
  const overviewRun = repo.getRun(overviewRunId);
  const startGen = overviewRun.publishedGeneration;
  let pendingId;
  if (restore) {
    const current = store.snapshot.records.find(r => r.id === 'claim-east-hours');
    pendingId = mutate(
      {
        action: 'batch',
        ontologyId: 'ops',
        records: [{ ...current, text: '每日十点开放，时间待核实。' }],
        forceReview: true,
        reason: '核对开放时间',
      },
      { actor: 'agent', runId: runObj.id }
    ).proposalIds[0];
  }

  // 2) Lock overview inventory at startGen, then publish a NEW claim in the background while overview runs!
  const lockedCorpus = overviewInventory(
    assessedClaims(store, { ontologyId: 'ops', projectId: 'all', includeAll: true })
  );
  assert.equal(
    lockedCorpus.items.some(c => c.id === 'claim-east-hours'),
    !restore
  );
  const groups = [
    {
      section: '入口管理',
      topic: '标牌与联动',
      claimIds: lockedCorpus.items.map(c => c.id),
    },
  ];
  const auditHash = topicAuditHash(lockedCorpus.version, groups);
  const overviewDraftId = mutate(
    {
      action: 'batch',
      ontologyId: 'ops',
      records: [
        {
          id: 'ops',
          kind: 'ontology',
          overview:
            '纸灯展包含东西入口管理规则。\n\n## 入口管理\n\n东入口标牌见 [东入口标牌](knowledge:claim-east-sign)。',
        },
      ],
      forceReview: true,
    },
    { actor: 'agent', runId: overviewRunId }
  ).proposalIds[0];
  const overviewProp = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(overviewDraftId).payload
  );
  repo.updateRun(overviewRunId, {
    status: 'running',
    threadId: 'ov-writer',
    overviewInventoryVersion: lockedCorpus.version,
    overviewTopicWork: groups,
  });
  repo.updateRun(overviewRunId, {
    status: 'completed',
    qualityReview: {
      directoryPolicy: directoryPolicyVersion,
      verdict: 'passed',
      routingVersion: 1,
      threadId: 'ov-reviewer',
      proposalHashes: { [overviewDraftId]: proposalHash(overviewProp) },
      overviewAudit: { hash: auditHash },
    },
  });

  if (restore) {
    store.db.prepare("UPDATE proposals SET state='dismissed' WHERE id=?").run(pendingId);
  } else
    mutate({
      action: 'upsert',
      record: {
        id: 'claim-late-arrival',
        kind: 'claim',
        ontologyId: 'ops',
        name: '西入口服务台',
        objectId: 'obj-west',
        text: '纸灯展西入口设临时服务台。',
        evidence: objB.evidence,
      },
    });
  const dirtyGen = store.publicationPolicy('ops').dirty;
  assert.ok(restore ? dirtyGen === startGen : dirtyGen > startGen);
  const pending = {
    ...repo.getRun(overviewRunId),
    changes: [{ id: overviewDraftId, state: 'pending' }],
  };
  const resume = patch =>
    KnowledgeAgent.prototype.overviewCorpus.call({ store, repo }, { ...pending, ...patch });
  assert.deepEqual(resume({}), lockedCorpus);
  assert.throws(() => resume({ previewOnly: true }), /范围或版本发生变化/);
  assert.throws(() => resume({ contract: { version: 6 } }), /范围或版本发生变化/);

  // Overview MUST still publish without throwing 409, advancing covered to startGen and scheduling incremental catch-up for dirtyGen!
  pub.tick();
  assert.match(store.overviewDocument('ops')?.body || '', /东入口标牌/);
  const policyAfter = store.publicationPolicy('ops');
  assert.equal(policyAfter.covered, startGen);
  assert.equal(policyAfter.scheduled, restore ? store.publication().generation : dirtyGen);
  const nextIds = changedOverviewIds(
    store,
    'ops',
    policyAfter.covered,
    policyAfter.scheduled,
    store.snapshot.records.find(r => r.id === 'ops')
  );
  assert.deepEqual(nextIds, [restore ? 'claim-east-hours' : 'claim-late-arrival']);
  assert.notEqual(policyAfter.overview_run, overviewRunId);
  pub.tick();
  assert.equal(store.publicationPolicy('ops').overview_run, policyAfter.overview_run);
  assert.equal(badPropId.length > 0, true);
}

test('2.2 & 2.3: businessContext 补充正文范围、多资料变更走 orchestrator.followUp、listMaterials 返回完整提炼状态字段', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-remote-extract-'));
  const service = await startDataService({
    root: join(root, 'data'),
    codeRoot: process.cwd(),
    automatic: false,
  });
  t.after(async () => {
    await service.close();
  });

  const client = new DataClient({
    root: service.store.root,
    url: 'http://127.0.0.1:' + service.port,
  });
  const mirror = new MaterialMirror(join(root, 'ontology'), client);
  const store = new KnowledgeStore(join(root, 'ontology'), {
    dataAccessor: mirror,
    sharedIdentities: true,
  });
  const repo = new AgentRepository(store, { recover: false });
  t.after(() => store.close());

  const saveRemoteDoc = (id, text, withImage = false) => {
    const src = {
      id,
      kind: 'document',
      title: '文档-' + id,
      url: 'https://example.larkoffice.com/docx/' + id,
      capturedAt: new Date().toISOString(),
    };
    const existed = service.store.getSource(id);
    const saved = service.store.saveSource(src, {
      source: src,
      blocks: [
        { id: 'b1', type: 'paragraph', text },
        { id: 'b2', type: 'paragraph', text: '补充段落-' + id },
      ],
      media: withImage ? [{ id: 'm1', asset: 'b'.repeat(64) + '.png', mime: 'image/png' }] : [],
      people: [],
    });
    if (!existed) {
      service.registry.setSource({ id, version: 0, role: 'current' }, { actor: 'human' });
    }
    return saved;
  };

  const d1 = saveRemoteDoc('LanternOne', '纸灯展主会场布置在东广场。', true);
  await mirror.refresh();

  const mutate = (input, ctx) =>
    store.mutate(
      {
        operationId: randomUUID(),
        expectedGeneration: store.publication().generation,
        ...input,
      },
      ctx
    );

  mutate({
    action: 'upsert',
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '纸灯展运营',
      body: '纸灯展运营规则指南。',
      constructionMode: 'manual',
    },
  });
  store.linkSource('ops', 'LanternOne');
  mutate({
    action: 'batch',
    ontologyId: 'ops',
    records: [
      {
        id: 'act-lantern',
        kind: 'concept',
        ontologyId: 'ops',
        name: '纸灯展',
        fields: {},
        evidence: [
          {
            sourceId: 'LanternOne',
            snapshotId: d1.snapshotId,
            blockId: 'b1',
            quote: '纸灯展主会场布置在东广场',
          },
        ],
      },
      {
        id: 'claim-plaza',
        kind: 'claim',
        ontologyId: 'ops',
        name: '主会场位置',
        objectId: 'act-lantern',
        text: '纸灯展主会场布置在东广场。',
        scope: { label: '东广场会场' },
        validFrom: '2026-11-01',
        evidence: [
          {
            sourceId: 'LanternOne',
            snapshotId: d1.snapshotId,
            blockId: 'b1',
            quote: '纸灯展主会场布置在东广场',
          },
        ],
      },
    ],
  });
  mutate({
    action: 'upsert',
    record: {
      ...store.snapshot.records.find(r => r.id === 'ops'),
      body: '## 已纳入业务\n\n- [纸灯展](knowledge:act-lantern)\n',
    },
  });

  // Verify businessContext affectedClaims includes text (<=260), scope, and validFrom.
  const ctx = businessContext(store, {
    ontologyId: 'ops',
    sourceIds: ['LanternOne'],
    sourceVersions: [{ id: 'LanternOne', snapshotId: d1.snapshotId }],
    guideSnapshot: {
      businesses: [{ id: 'act-lantern', name: '纸灯展', aliases: [], objects: [] }],
    },
  });
  assert.equal(ctx.affectedClaims.length, 1);
  assert.equal(ctx.affectedClaims[0].text, '纸灯展主会场布置在东广场。');
  assert.equal(ctx.affectedClaims[0].scope, '东广场会场');
  assert.equal(ctx.affectedClaims[0].validFrom, '2026-11-01');

  // Enable continuousFrom and verify scheduleBusinessUpdates batches >1 changed materials into orchestrator.followUp!
  mutate({
    action: 'upsert',
    record: {
      ...store.snapshot.records.find(r => r.id === 'ops'),
      continuousFrom: mirror.state.manifest.cursor,
    },
  });
  const d2 = saveRemoteDoc('LanternTwo', '纸灯展分会场设在南长廊。');
  const d3 = saveRemoteDoc('LanternThree', '纸灯展媒体签到处设在北门。');
  await mirror.refresh();

  const sources = new OntologySources(store, client);
  const followUpCalls = [];
  const agentWithOrchestrator = {
    store,
    repo,
    sources,
    pump() {},
    orchestrator: {
      collectionCoverage: async () => new Map(),
      followUp: async payload => {
        followUpCalls.push(payload);
        return { id: 'batch-1' };
      },
    },
  };
  await scheduleBusinessUpdates(agentWithOrchestrator);
  assert.equal(followUpCalls.length, 1);
  assert.equal(followUpCalls[0].items.length, 2);

  // Verify OntologyExtraction.listMaterials structured status fields:
  // LanternOne has published citation at d1.snapshotId -> 'extracted', publishedClaimCount: 1, imageCount: 1, blockCount: 2
  // LanternTwo has never been extracted -> 'unextracted'
  // Create a waiting run on LanternTwo to verify pausedRunId, then update LanternOne to V2 to verify 'updated'!
  store.linkSource('ops', 'LanternTwo');
  const waitingRun = repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['LanternTwo'],
    materialSelection: [
      { sourceId: 'LanternTwo', snapshotId: d2.snapshotId, versionToken: 'tok-2' },
    ],
  });
  repo.updateRun(waitingRun.id, { status: 'waiting' });

  const extraction = new OntologyExtraction(store, sources, { repo, pump() {} });
  const listBeforeUpdate = await extraction.listMaterials({ ontologyId: 'ops', records: true });
  const item1 = listBeforeUpdate.items.find(i => i.sourceId === 'LanternOne');
  const item2 = listBeforeUpdate.items.find(i => i.sourceId === 'LanternTwo');
  const item3 = listBeforeUpdate.items.find(i => i.sourceId === 'LanternThree');

  assert.equal(item1.blockCount, 2);
  assert.equal(item1.imageCount, 1);
  assert.equal(item1.extractionStatus, 'extracted');
  assert.equal(item1.lastExtractedSnapshotId, d1.snapshotId);
  assert.equal(item1.publishedClaimCount, 1);
  assert.equal(item1.pausedRunId, null);

  assert.equal(item2.extractionStatus, 'unextracted');
  assert.equal(item2.pausedRunId, waitingRun.id);
  assert.equal(item3.extractionStatus, 'unextracted');
  assert.ok(d3.snapshotId);

  // Update LanternOne to a new snapshot -> latest version becomes 'updated' while lastExtractedSnapshotId stays d1.snapshotId!
  const d1V2 = saveRemoteDoc('LanternOne', '纸灯展主会场改至中心草坪。', true);
  await mirror.refresh();
  const listAfterUpdate = await extraction.listMaterials({ ontologyId: 'ops' });
  const updatedSource1 = listAfterUpdate.items.find(i => i.sourceId === 'LanternOne');
  assert.notEqual(d1V2.snapshotId, d1.snapshotId);
  assert.equal(updatedSource1.extractionStatus, 'updated');
  assert.equal(updatedSource1.lastExtractedSnapshotId, d1.snapshotId);
  assert.equal(updatedSource1.publishedClaimCount, 1);
});

test('3.1 & 3.2: organizeWithCodex 采集真实 Token 用量与支持 AbortSignal 中止，名册保存 usage、follow 限流 2 并发、局部小改免全表盲翻', async () => {
  // 1) Direct test of organizeWithCodex token collection + AbortSignal interruption
  class FakeRpc extends EventEmitter {
    closed = false;
    async close() {
      this.closed = true;
      this.emit('disconnected', new Error('closed'));
    }
  }

  const usageResult = await organizeWithCodex({
    tools: [],
    call: async () => ({}),
    config: { model: 'gpt-5.4-codex', effort: 'high' },
    title: '纸灯展会议纪要',
    signal: new AbortController().signal,
    createRpc: () => new FakeRpc(),
    openThread: async () => ({
      threadId: 'th-1',
      model: 'gpt-5.4-codex',
      effort: 'high',
    }),
    runTurn: (_rpc, { onEvent }) => ({
      interrupt: async () => {},
      done: (async () => {
        onEvent({
          method: 'thread/tokenUsage/updated',
          params: {
            tokenUsage: {
              total: {
                inputTokens: 1200,
                cachedInputTokens: 400,
                outputTokens: 350,
                reasoningOutputTokens: 150,
                totalTokens: 1550,
              },
            },
          },
        });
        return { threadId: 'th-1', turnId: 'tu-1', text: 'ok' };
      })(),
    }),
  });
  assert.equal(usageResult.model, 'gpt-5.4-codex');
  assert.equal(usageResult.effort, 'high');
  assert.deepEqual(usageResult.usage, {
    inputTokens: 1200,
    cachedInputTokens: 400,
    outputTokens: 350,
    reasoningOutputTokens: 150,
    totalTokens: 1550,
    model: 'gpt-5.4-codex',
    effort: 'high',
  });

  // Test AbortSignal interrupting an in-flight organizeWithCodex session
  const abortController = new AbortController();
  let interrupted = false;
  await assert.rejects(
    organizeWithCodex({
      tools: [],
      call: async () => ({}),
      config: { model: 'gpt-5.4-codex', effort: 'medium' },
      title: '长耗时会话',
      signal: abortController.signal,
      createRpc: () => new FakeRpc(),
      openThread: async () => ({ threadId: 'th-abort', model: 'gpt-5.4-codex', effort: 'medium' }),
      runTurn: () => {
        setTimeout(() => abortController.abort(), 15);
        return {
          interrupt: async () => {
            interrupted = true;
          },
          done: new Promise((_resolve, reject) => {
            abortController.signal.addEventListener('abort', () => reject(new Error('aborted')), {
              once: true,
            });
          }),
        };
      },
    }),
    /已停止/
  );
  assert.equal(interrupted, true);

  // 2) Test OrganizationRosterAgent: usage saved, follow() capped at <=2 concurrency, and localized small change skips reading 5+ unrelated pages!
  const bigRows = Array.from({ length: 110 }, (_, idx) => ({
    ref: `r${idx + 1}/A${idx + 1}`,
    blockId: `r${idx + 1}`,
    sheet: 'roster',
    cell: `A${idx + 1}`,
    merge: '',
    text: `第 ${idx + 1} 行岗位职责与长说明：${'纸灯展现场执行与安全协调职责明细。'.repeat(22)}`,
    people: [{ id: 'p-1', name: '林夏' }],
  }));

  let activeConcurrency = 0;
  let peakConcurrency = 0;
  const finishedPayloads = [];
  const pagesReadPerBook = new Map();

  const rosterClient = {
    async request(path, input) {
      if (path === '/v1/org/follow') {
        return { bookIds: ['b1', 'b2', 'b3', 'b4', 'b5'] };
      }
      if (path === '/v1/org/prepare') {
        const isSmallChange = input.bookId === 'b1';
        return {
          job: { id: 'job-' + input.bookId, bookId: input.bookId, attempt: 'att-1' },
          book: { id: input.bookId, name: '名册-' + input.bookId, type: 'project' },
          reading: {
            sourceId: 'src-1',
            snapshotId: 'c'.repeat(64),
            title: '纸灯展排班总表',
            rows: isSmallChange ? bigRows : bigRows.slice(0, 2),
          },
          changes: isSmallChange ? { refs: ['r55/A55'], removed: [] } : null,
          existing: [],
        };
      }
      if (path === '/v1/org/finish') {
        finishedPayloads.push(input);
        return { id: input.id, status: 'saved', model: input.model };
      }
      throw new Error('unexpected path ' + path);
    },
  };

  const rosterAgent = new OrganizationRosterAgent(rosterClient, {
    defaults: () => ({
      execute: { model: 'gpt-5.4-mini', effort: 'medium' },
      review: { model: 'gpt-5.4', effort: 'high' },
    }),
    run: async ({ tools, call, prompt }) => {
      activeConcurrency++;
      peakConcurrency = Math.max(peakConcurrency, activeConcurrency);
      try {
        await delay(20);
        const isReview = tools.some(t => t.name === 'review_duties');
        const isB1 = prompt.includes('名册-b1');
        if (isB1) {
          // Localized small change on 5+ page sheet: read ONLY page 0 (header) and the changed page (last page), NOT middle pages!
          const match = /必读分页为 ([0-9、]+)/.exec(prompt);
          assert.ok(match, 'localized change prompt should specify required pages');
          const reqPages = match[1].split('、').map(Number);
          assert.ok(reqPages.length < 4, 'should require fewer than all pages');
          for (const p of reqPages) {
            await call('read_original', { page: p });
            pagesReadPerBook.set('b1', (pagesReadPerBook.get('b1') || 0) + 1);
          }
          if (!isReview) {
            await call('propose_duties', {
              items: [
                {
                  section: '现场组',
                  unit: '',
                  scope: '西入口',
                  role: '值班长',
                  people: ['p-1'],
                  unresolved: [],
                  evidence: [{ ref: 'r55/A55', quote: '第 55 行岗位职责' }],
                },
              ],
            });
          } else {
            await call('read_drafts', { page: 0 });
            await call('review_duties', {
              items: [{ index: 0, pass: true, reason: '原格一致' }],
            });
          }
          await call('finish_roster', { notes: '仅第 55 行变动' });
        } else {
          await call('read_original', { page: 0 });
          await call('finish_roster', { notes: '无新增岗位' });
        }
        return {
          model: isReview ? 'gpt-5.4' : 'gpt-5.4-mini',
          effort: isReview ? 'high' : 'medium',
          usage: {
            inputTokens: isReview ? 500 : 800,
            cachedInputTokens: 100,
            outputTokens: 120,
            reasoningOutputTokens: 40,
            totalTokens: isReview ? 620 : 920,
          },
        };
      } finally {
        activeConcurrency--;
      }
    },
  });

  await rosterAgent.follow();
  assert.equal(finishedPayloads.length, 5);
  assert.ok(peakConcurrency <= 2, `expected peak concurrency <= 2, got ${peakConcurrency}`);
  const b1Finish = finishedPayloads.find(p => p.id === 'job-b1');
  assert.ok(b1Finish.usage);
  assert.equal(b1Finish.usage.inputTokens, 1300);
  assert.equal(b1Finish.usage.totalTokens, 1540);
  assert.ok(b1Finish.usage.stages.extract && b1Finish.usage.stages.review);
});

test('4.1, 4.2 & 4.3: derived 快照仅留最近 5 个（重置亦清理）、MaterialMirror 有界缓存与零变更免写盘、bootstrap 剔除 superseded 膨胀', async t => {
  const { root, store, mutate, evidence } = createLocalFixture(t);

  // 4.1: Publish 9 times and assert derived/*.json retains at most 5 snapshots including active indexId!
  for (let i = 0; i < 9; i++) {
    mutate({
      action: 'upsert',
      record: {
        id: 'obj-derived-' + i,
        kind: 'concept',
        ontologyId: 'ops',
        name: '测试词条 ' + i,
        fields: {},
        evidence,
      },
    });
  }
  const derivedDir = join(root, 'derived');
  const filesAfterPublishes = readdirSync(derivedDir).filter(f => f.endsWith('.json'));
  assert.equal(filesAfterPublishes.length, 5);
  assert.ok(filesAfterPublishes.includes(store.publication().indexId + '.json'));

  // 4.3: Insert superseded spam proposals alongside pending and dismissed proposals; bootstrap excludes superseded by default!
  for (let i = 0; i < 15; i++) {
    store.db
      .prepare("INSERT INTO proposals VALUES(?,?,?,'superseded',?)")
      .run(
        'sup-' + i,
        'ops',
        JSON.stringify({ id: 'sup-' + i, ontologyId: 'ops', records: [], baseHashes: {} }),
        new Date().toISOString()
      );
  }
  const pendingPropId = mutate({
    action: 'upsert',
    record: {
      id: 'obj-pending-check',
      kind: 'concept',
      ontologyId: 'ops',
      name: '待审词条',
      fields: {},
      evidence,
    },
    forceReview: true,
  }).proposalIds[0];
  const dismissedPropId = mutate({
    action: 'upsert',
    record: {
      id: 'obj-dismissed-check',
      kind: 'concept',
      ontologyId: 'ops',
      name: '驳回词条',
      fields: {},
      evidence,
    },
    forceReview: true,
  }).proposalIds[0];
  mutate({
    action: 'review',
    proposalId: dismissedPropId,
    decision: 'dismissed',
    reason: '测试驳回',
  });

  const defaultBoot = store.bootstrap('ops');
  assert.ok(defaultBoot.proposals.some(p => p.id === pendingPropId));
  assert.ok(defaultBoot.proposals.some(p => p.id === dismissedPropId));
  assert.equal(
    defaultBoot.proposals.some(p => p.state === 'superseded'),
    false
  );
  const fullBoot = store.bootstrap('ops', { includeHistoryProposals: true });
  assert.ok(fullBoot.proposals.filter(p => p.state === 'superseded').length >= 15);

  // Reset ontology also cleans pre-reset derived/*.json snapshots!
  mutate(
    {
      action: 'resetOntology',
      ontologyId: 'ops',
      confirmation: 'ops',
      mode: 'guide-only',
      reason: '验证重置清理派生快照',
    },
    { actor: 'human', resetAuthorized: true, backupId: 'bak-test' }
  );
  const filesAfterReset = readdirSync(derivedDir).filter(f => f.endsWith('.json'));
  assert.equal(filesAfterReset.length, 1);
  assert.equal(filesAfterReset[0], store.publication().indexId + '.json');

  // 4.2: MaterialMirror uses BoundedCache(128) and avoids redundant stateFile writes when unchanged!
  const mirrorRoot = mkdtempSync(join(tmpdir(), 'luli-mirror-bounded-'));
  const rawPayload = JSON.stringify({
    source: { id: 'src-1', capturedAt: '2026-11-01T00:00:00Z' },
    blocks: [{ id: 'b1', text: '纸灯展缓存测试' }],
  });
  const snapHash = sha(rawPayload);
  let reqSeq = 0;
  const fakeClient = {
    async request(path) {
      if (path === '/v1/consumer/manifest') {
        reqSeq++;
        return {
          id: 'man-' + reqSeq,
          requestId: 'req-' + reqSeq,
          createdAt: new Date(Date.now() + reqSeq * 1000).toISOString(),
          schemaVersion: 1,
          cursor: 1,
          sources: [
            {
              id: 'src-1',
              kind: 'document',
              title: '缓存文档',
              snapshotId: snapHash,
              capturedAt: '2026-11-01T00:00:00Z',
            },
          ],
          versions: [
            {
              sourceId: 'src-1',
              snapshotId: snapHash,
              capturedAt: '2026-11-01T00:00:00Z',
              blockIds: ['b1'],
              imageIds: [],
            },
          ],
          aliases: [],
          readPolicies: { 'src-1': { parts: ['body'] } },
        };
      }
      if (path.startsWith('/v1/consumer/snapshot?')) return { raw: rawPayload };
      if (path.startsWith('/v1/consumer/citation?')) {
        return {
          sourceId: 'src-1',
          snapshotId: snapHash,
          source: {
            id: 'src-1',
            kind: 'document',
            title: '缓存文档',
            snapshotId: snapHash,
            capturedAt: '2026-11-01T00:00:00Z',
          },
          raw: rawPayload,
        };
      }
      throw new Error('unexpected ' + path);
    },
  };
  const mirror = new MaterialMirror(mirrorRoot, fakeClient);
  assert.ok(mirror.cache instanceof BoundedCache);
  assert.equal(mirror.cache.maxEntries, 512);

  for (let i = 0; i < 550; i++) {
    mirror.cache.set('k-' + i, { idx: i });
  }
  assert.equal(mirror.cache.size, 512);
  assert.equal(mirror.cache.has('k-0'), false);
  assert.equal(mirror.cache.has('k-549'), true);

  await mirror.refresh();
  const firstStat = statSync(mirror.stateFile, { bigint: true });
  await delay(15);
  // Second refresh with identical cursor/sources/versions (even with new manifest id/createdAt) must NOT rewrite catalog.json!
  await mirror.refresh();
  await mirror.prefetchCitation('src-1', snapHash);
  const secondStat = statSync(mirror.stateFile, { bigint: true });
  assert.equal(secondStat.ino, firstStat.ino);
  assert.equal(secondStat.mtimeNs, firstStat.mtimeNs);
});
