import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { proposalHash, reviewOutcome } from '../../src/workbench/agents/agent-review-flow.mjs';
import {
  buildBatchHistoryView,
  historyIndex,
} from '../../src/workbench/agents/agent-run-history.mjs';
import { historyView } from '../../public/agents/agent-run-view.mjs';
import { agentView } from '../../public/agents/agent-view.mjs';
import { agentConfigView, agentConfigInput } from '../../public/agents/agent-model-settings.mjs';
import { runStatus } from '../../public/materials/material-sync-ui.mjs';
import { workbenchModules } from '../../public/core/workbench-route.mjs';

test('repairCandidate supports atomic renameIds on unpublished draft objects and cascades references', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-rename-'));
  const store = new KnowledgeStore(dir);
  new AgentRepository(store);
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: {
        id: 'ops',
        kind: 'ontology',
        name: '活动运营',
        body: '指南',
        constructionMode: 'manual',
      },
    },
    { actor: 'human' }
  );
  const srcId = 'src-demo';
  const blockId = 'blk-1';
  const savedSource = store.saveSource(
    { id: srcId, kind: 'chat', title: '大促日会群', ontologyId: 'ops' },
    {
      source: { id: srcId },
      blocks: [
        { id: blockId, text: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。', type: 'paragraph' },
      ],
      media: [],
      people: [],
    }
  );
  const snapId = savedSource.snapshotId;
  const ev = [
    {
      sourceId: srcId,
      snapshotId: snapId,
      blockId,
      quote: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。',
    },
  ];
  const run = {
    id: 'run-1',
    ontologyId: 'ops',
    taskType: 'extract',
    repairRound: 1,
    sourceVersions: [{ id: srcId, snapshotId: snapId, title: '大促日会群', kind: 'chat' }],
  };
  store.db
    .prepare(
      "INSERT INTO agent_read_ledger(run_id,source_id,snapshot_id,kind,item_id) VALUES(?,?,?,'block',?)"
    )
    .run(run.id, srcId, snapId, blockId);

  const activity = {
    id: 'ops-us-holiday-haul-2026',
    kind: 'concept',
    ontologyId: 'ops',
    name: '2026 Holiday Haul',
    body: '',
    fields: { category: '活动' },
    aliases: [],
    evidence: ev,
  };
  const claim = {
    id: 'claim-hh-skm',
    kind: 'claim',
    claimType: 'fact',
    ontologyId: 'ops',
    objectId: 'ops-us-holiday-haul-2026',
    name: 'Holiday Haul 报名限定 SKM P4+',
    text: '2026 Holiday Haul 报名限定 SKM P4+ 商品池。',
    scope: { activityObjectId: 'ops-us-holiday-haul-2026' },
    state: 'adopted',
    evidence: ev,
  };
  const submitted = store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'batch',
      ontologyId: 'ops',
      records: [activity, claim],
      reason: '首次提炼活动与报名知识',
      forceReview: true,
    },
    { actor: 'agent', runId: run.id }
  );
  const proposal = JSON.parse(
    store.db.prepare("SELECT payload FROM proposals WHERE state='pending' LIMIT 1").get().payload
  );

  const repaired = store.repairCandidate(
    run,
    {
      proposalId: proposal.id,
      expectedHash: proposalHash(proposal),
      renameIds: { 'ops-us-holiday-haul-2026': 'act-holiday-haul-2026' },
      patches: [{ id: 'ops-us-holiday-haul-2026', name: '2026 Holiday Haul（市场待核）' }],
      reason: '改用中性活动编号并同步关联知识',
    },
    'op-rename-draft-1'
  );

  assert.deepEqual(repaired.renamed, { 'ops-us-holiday-haul-2026': 'act-holiday-haul-2026' });
  const stored = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(proposal.id).payload
  );
  const renamedAct = stored.records.find(r => r.id === 'act-holiday-haul-2026');
  const updatedClaim = stored.records.find(r => r.id === 'claim-hh-skm');
  assert.ok(renamedAct);
  assert.equal(renamedAct.name, '2026 Holiday Haul（市场待核）');
  assert.equal(updatedClaim.objectId, 'act-holiday-haul-2026');
  assert.equal(updatedClaim.scope.activityObjectId, 'act-holiday-haul-2026');
  assert.equal(Object.hasOwn(stored.baseHashes, 'act-holiday-haul-2026'), true);
  assert.equal(Object.hasOwn(stored.baseHashes, 'ops-us-holiday-haul-2026'), false);
});

test('reviewOutcome circuit-breaks immediately on repair save error or unchanged candidates', () => {
  const prevReview = {
    routingVersion: 1,
    threadId: 'rev-1',
    fingerprint: 'fp-same',
    coverageHash: 'cov-1',
    findings: [{ severity: 'blocking', description: '编号带市场', proposalIds: ['p1'] }],
  };
  const nextReview = {
    routingVersion: 1,
    threadId: 'rev-2',
    fingerprint: 'fp-same',
    coverageHash: 'cov-1',
    verdict: 'changes_requested',
    findings: [
      {
        severity: 'blocking',
        description: '编号仍带市场',
        proposalIds: ['p1'],
        attemptedFixes: 1,
      },
    ],
  };

  const blockedBySave = reviewOutcome(
    {
      repairRound: 1,
      attempt: 2,
      qualityReview: prevReview,
      repairErrors: [{ message: '对象不在本体中' }],
    },
    nextReview
  );
  assert.equal(blockedBySave.status, 'partial');
  assert.equal(blockedBySave.reviewCheckpoint.circuitBroken, true);
  assert.equal(blockedBySave.reviewCheckpoint.systemBlocked, true);
  assert.equal(blockedBySave.reviewCheckpoint.lastSaveError, '对象不在本体中');

  const unchangedStop = reviewOutcome(
    {
      repairRound: 1,
      attempt: 2,
      qualityReview: prevReview,
      repairErrors: [],
    },
    nextReview
  );
  assert.equal(unchangedStop.status, 'partial');
  assert.equal(unchangedStop.reviewCheckpoint.circuitBroken, true);
  assert.equal(unchangedStop.reviewCheckpoint.unchangedCandidates, true);
});

test('ontology navigation removes 待确认, Agent 管理 keeps 2 tabs with badge, and batch detail puts 逐条产出结果 at bottom', () => {
  const ontologyMod = workbenchModules.find(m => m.id === 'ontology');
  assert.equal(
    ontologyMod.sections.some(([id]) => id === 'review'),
    false
  );

  const agentMarkup = agentView({
    ontology: 'ops',
    agentTab: 'runs',
    data: { agents: [], defaults: {}, records: [], pendingCount: 2 },
    runIssues: { decisions: [{ id: 'd1' }, { id: 'd2' }], systems: [] },
    batchIndex: [],
    runIndex: [],
  });
  assert.match(agentMarkup, /Agent 清单/);
  assert.match(agentMarkup, /执行记录[\s\S]*<span class="badge"[^>]*>2<\/span>/);
  assert.match(agentMarkup, /连续处理待确认（2）/);

  const batch = buildBatchHistoryView(
    {
      id: 'b-1',
      title: '日会整理',
      ontologyId: 'ops',
      status: 'partial',
      concurrency: 1,
      laneRunIds: ['r-1'],
      createdAt: '2026-12-04T01:48:00.000Z',
      updatedAt: '2026-12-04T01:53:00.000Z',
    },
    new Map([
      [
        'r-1',
        {
          run: {
            id: 'r-1',
            status: 'partial',
            title: '日会群',
            gaps: [{ description: '12 月 GMV 表未收录' }],
          },
          history: {
            sources: [{ id: 's-1', title: '日会群' }],
            calls: [],
            items: [{ id: 'cl-1', kind: 'create', name: '报名限定 SKM P4+', state: 'pending' }],
          },
        },
      ],
    ])
  );
  batch.issues = [
    { id: 'd-1', type: 'decision', description: '确认适用市场', sources: [], options: [] },
  ];

  const detailMarkup = historyView({
    id: batch.id,
    ontology: 'ops',
    data: { records: [] },
    batchDetail: batch,
  });
  assert.ok(detailMarkup.includes('去确认'));
  assert.ok(detailMarkup.includes('逐条产出结果'));
  assert.ok(detailMarkup.includes('未收录资料说明'));
  assert.ok(detailMarkup.indexOf('执行步骤') < detailMarkup.indexOf('任务全程时间线'));
  assert.ok(detailMarkup.indexOf('任务全程时间线') < detailMarkup.indexOf('逐条产出结果'));
  assert.ok(detailMarkup.indexOf('逐条产出结果') < detailMarkup.indexOf('未收录资料说明'));
});

test('independent-reviewer config includes auto-publish toggle and 执行记录 surfaces 待发布 & policy link', () => {
  const reviewer = {
    id: 'independent-reviewer',
    name: '独立审查员',
    role: '核对原文与候选',
    goal: '独立审查',
    instructions: '逐条核对',
    enabled: true,
    version: 1,
    modelMode: 'default_review',
    skills: [],
    contextReads: [],
    rules: { maxReworkRounds: 2 },
  };
  const manager = { ...reviewer, id: 'ontology-manager', name: '本体管理 Agent', rules: {} };
  const policies = [
    { ontologyId: 'ops', ontologyName: '活动运营本体', enabled: false, overviewEnabled: true },
  ];

  const reviewerHtml = agentConfigView(reviewer, { defaults: {}, publicationPolicies: policies });
  assert.match(reviewerHtml, /审查后发布方式/);
  assert.match(reviewerHtml, /审查通过后自动发布/);
  assert.match(reviewerHtml, /name="pub:ops"/);

  const managerHtml = agentConfigView(manager, { defaults: {}, publicationPolicies: policies });
  assert.doesNotMatch(managerHtml, /审查后发布方式/);

  const values = new Map([
    ['name', '独立审查员'],
    ['role', '核对原文与候选'],
    ['goal', '独立审查'],
    ['instructions', '逐条核对'],
    ['enabled', 'on'],
    ['modelMode', 'default_review'],
    ['rule:maxReworkRounds', '2'],
    ['pub:ops', 'on'],
  ]);
  const savedInput = agentConfigInput(reviewer, {}, values, { publicationPolicies: policies });
  assert.deepEqual(savedInput.publicationPolicies, [{ ontologyId: 'ops', enabled: true }]);

  const runsHtml = agentView({
    ontology: 'ops',
    agentTab: 'runs',
    publicationPolicy: { ontologyId: 'ops', enabled: false },
    data: {
      agents: [],
      defaults: {},
      records: [{ id: 'ops', kind: 'ontology', name: '活动运营本体' }],
    },
    runIssues: {
      decisions: [],
      publishables: [
        {
          id: 'pub:p-1',
          type: 'publish',
          proposalId: 'p-1',
          title: '2026 Holiday Haul',
          recordIds: ['ops-holiday-haul-2026'],
        },
      ],
      systems: [],
    },
    batchIndex: [
      {
        id: 'b-1',
        title: '手动获取',
        status: 'partial',
        publishCount: 1,
        firstPublishId: 'pub:p-1',
      },
    ],
    runIndex: [],
  });
  assert.match(runsHtml, /自动发布：已关闭/);
  assert.match(runsHtml, /data-id="independent-reviewer"/);
  assert.match(runsHtml, /待发布（1）/);
  assert.match(runsHtml, /去发布/);
});

test('waiting/stalled runs normalize to 已暂停 status badge instead of dumping raw phase prose', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-status-'));
  const store = new KnowledgeStore(dir);
  const repo = new AgentRepository(store);
  t.after(async () => {
    store.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: { id: 'ops', kind: 'ontology', name: '活动运营本体' },
    },
    { actor: 'human' }
  );
  const run = repo.createRun({ ontologyId: 'ops', taskType: 'overview', sourceIds: [] });
  repo.updateRun(run.id, {
    status: 'waiting',
    phase: '连续执行没有新进展，等待调整要求',
  });
  const items = historyIndex(repo, 'ops');
  assert.equal(items[0].status, '已暂停');
  assert.match(runStatus(items[0].status), /run-status is-partial/);
  assert.match(runStatus('已发布'), /run-status is-done/);
  assert.match(runStatus('执行失败'), /run-status is-failed/);
});
