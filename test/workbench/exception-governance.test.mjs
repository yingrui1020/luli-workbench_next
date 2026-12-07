import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { AgentRepository } from '../../src/workbench/agents/agent-store.mjs';
import { proposalHash } from '../../src/workbench/agents/agent-review-flow.mjs';
import { historyView } from '../../public/agents/agent-run-view.mjs';

test('repairCandidate allows re-linking a claim to a sibling pending business object in the same run', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'luli-sibling-obj-'));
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
        name: '示例本体',
        body: '指南',
        constructionMode: 'manual',
      },
    },
    { actor: 'human' }
  );
  store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'upsert',
      record: {
        id: 'obj-old-event',
        kind: 'concept',
        ontologyId: 'ops',
        name: '既有活动对象',
        body: '',
        fields: { category: '活动' },
        aliases: [],
      },
    },
    { actor: 'human' }
  );

  const srcId = 'src-demo';
  const blockId = 'blk-1';
  const savedSource = store.saveSource(
    { id: srcId, kind: 'document', title: '活动说明文档', ontologyId: 'ops' },
    {
      source: { id: srcId },
      blocks: [
        { id: blockId, text: '冬季大促招商活动统一在 12 月 1 日开启报名。', type: 'paragraph' },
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
      quote: '冬季大促招商活动统一在 12 月 1 日开启报名。',
    },
  ];
  const run = {
    id: 'run-sibling-1',
    ontologyId: 'ops',
    taskType: 'extract',
    repairRound: 1,
    sourceVersions: [{ id: srcId, snapshotId: snapId, title: '活动说明文档', kind: 'document' }],
  };
  store.db
    .prepare(
      "INSERT INTO agent_read_ledger(run_id,source_id,snapshot_id,kind,item_id) VALUES(?,?,?,'block',?)"
    )
    .run(run.id, srcId, snapId, blockId);

  // Proposal A creates the new business object (still pending during rework).
  const newObj = {
    id: 'obj-winter-campaign',
    kind: 'concept',
    ontologyId: 'ops',
    name: '冬季大促招商活动',
    body: '',
    fields: { category: '活动' },
    aliases: [],
    evidence: ev,
  };
  const resA = store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'batch',
      records: [newObj],
      reason: '新建独立招商活动对象',
      forceReview: true,
    },
    { actor: 'agent', runId: run.id }
  );
  assert.equal(resA.proposalIds.length, 1);

  // Proposal B has a claim initially linked to obj-old-event.
  const claim = {
    id: 'claim-winter-start',
    kind: 'claim',
    claimType: 'fact',
    ontologyId: 'ops',
    name: '冬季大促报名开启时间',
    text: '冬季大促招商活动统一在 12 月 1 日开启报名。',
    body: '冬季大促招商活动统一在 12 月 1 日开启报名。',
    objectId: 'obj-old-event',
    scope: { label: '冬季大促', activityObjectId: 'obj-old-event' },
    evidence: ev,
  };
  const resB = store.mutate(
    {
      operationId: randomUUID(),
      expectedGeneration: store.publication().generation,
      action: 'batch',
      records: [claim],
      reason: '提炼报名时间',
      forceReview: true,
    },
    { actor: 'agent', runId: run.id }
  );
  const propBId = resB.proposalIds[0];
  const propBRow = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(propBId).payload
  );

  // Rework re-links the claim in Proposal B to the pending object in Proposal A.
  const repairResult = store.repairCandidate(
    run,
    {
      proposalId: propBId,
      expectedHash: proposalHash(propBRow),
      patches: [
        {
          id: 'claim-winter-start',
          objectId: 'obj-winter-campaign',
          scope: { label: '冬季大促', activityObjectId: 'obj-winter-campaign' },
        },
      ],
      reason: '按独立审查意见改挂到新建的独立招商活动对象',
    },
    'op-repair-sibling'
  );
  assert.equal(repairResult.amended, 1);

  // Even after Proposal A publishes first, Proposal B should NOT report targetChanged for obj-winter-campaign.
  store.db.prepare("UPDATE proposals SET state='accepted' WHERE id=?").run(resA.proposalIds[0]);
  const publishedObj = store.normalize(newObj, undefined, { actor: 'agent', runId: run.id });
  const recordsById = new Map(
    [...store.snapshot.records, publishedObj].map(record => [record.id, record])
  );
  const updatedPropB = JSON.parse(
    store.db.prepare('SELECT payload FROM proposals WHERE id=?').get(propBId).payload
  );
  const changedRefs = store.proposalChangedReferences(updatedPropB, recordsById);
  assert.equal(changedRefs.length, 0);
});

test('system exception UI shows run ID and AI copy button without user-facing retry CTA', () => {
  const html = historyView({
    id: 'batch-demo-001',
    ontology: 'ops',
    route: { page: 'agent-runs', batch: 'batch-demo-001' },
    historyFilter: { text: '', source: 'all', status: 'all', page: 0 },
    data: { ontologies: [{ id: 'ops', name: '示例本体' }], records: [] },
    agents: [],
    batchDetail: {
      id: 'batch-demo-001',
      title: '演示批次',
      ontologyId: 'ops',
      triggerLabel: '资料同步后整理',
      status: 'partial',
      concurrency: 1,
      createdAt: '2026-12-06T10:00:00.000Z',
      durationMs: 12000,
      totalTokens: 50000,
      sources: [],
      items: [],
      unarchivedNotes: [],
      incompleteTasks: [],
      steps: { prep: null, step2Runs: [], wrap: null, overview: [] },
      timeline: null,
      decisions: [],
      issues: [
        {
          id: 'sys:run-abc-1234',
          type: 'system',
          runId: 'run-abc-1234',
          batchId: 'batch-demo-001',
          ontologyId: 'ops',
          title: '演示文档',
          phase: '已达到单次 Token 预算上限',
          summary: '累计消耗已达到单次预算上限',
          maintenanceStatus: 'open',
        },
      ],
    },
  });
  assert.match(html, /run-abc-1234/);
  assert.match(html, /复制 ID 给 AI/);
  assert.match(html, /history-issue-copy/);
  assert.doesNotMatch(html, /查看异常与重试/);
  assert.doesNotMatch(html, /修复并重试/);
});
