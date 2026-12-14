import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdaptiveConcurrencyController } from '../../src/workbench/agents/adaptive-concurrency.mjs';
import { sampleLargeTables } from '../../src/workbench/knowledge/large-table-sampling.mjs';
import {
  executeCodexTurn,
  isRateLimitError,
  transientConnection,
} from '../../src/clients/codex-client.mjs';
import { ReviewedPublication } from '../../src/workbench/knowledge/reviewed-publication.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import { BatchOrchestrator } from '../../src/workbench/agents/batch-orchestrator.mjs';
import { filterExtractionItems } from '../../public/materials/extraction-dialog.mjs';

test('review timeout tracks real activity but ignores heartbeats and unrelated turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rpc = new EventEmitter();
  rpc.request = async () => ({ turn: { id: 'review' } });
  const scope = { threadId: 'reviewer', turnId: 'review' };
  const start = () => executeCodexTurn(rpc, { ...scope, prompt: 'review', idleMs: 60_000 });
  const session = start();
  await Promise.resolve();
  t.mock.timers.tick(50_000);
  rpc.emit('toolActivity', scope);
  t.mock.timers.tick(50_000);
  rpc.emit('event', { method: 'item/agentMessage/delta', params: { ...scope, delta: '进展' } });
  t.mock.timers.tick(50_000);
  const usage = {
    method: 'thread/tokenUsage/updated',
    params: { ...scope, tokenUsage: { total: { totalTokens: 8 } } },
  };
  rpc.emit('event', usage);
  t.mock.timers.tick(50_000);
  assert.equal(rpc.listenerCount('event'), 1);
  rpc.emit('event', usage);
  rpc.emit('event', { method: 'heartbeat', params: scope });
  rpc.emit('toolActivity', { ...scope, turnId: 'other' });
  rpc.emit('toolActivity', { ...scope, threadId: 'other' });
  const failed = assert.rejects(
    session.done,
    e => e.code === 'TURN_IDLE' && transientConnection(e)
  );
  t.mock.timers.tick(10_000);
  await failed;
  assert.equal(rpc.listenerCount('event'), 0);
  assert.equal(rpc.listenerCount('toolActivity'), 0);
  const healthy = start();
  await Promise.resolve();
  rpc.emit('event', {
    method: 'turn/completed',
    params: { ...scope, turn: { id: 'review', status: 'completed' } },
  });
  assert.equal((await healthy.done).turnId, 'review');
  t.mock.timers.tick(120_000);
  assert.equal(rpc.listenerCount('disconnected'), 0);
});

test('AdaptiveConcurrencyController keeps 24-lane peak, throttles on 429/host/collection, and ramps back up', () => {
  let now = 1_000_000;
  let hostMetrics = {
    cpus: 8,
    load1m: 2,
    loadRatio: 0.25,
    totalMem: 16e9,
    availMem: 10e9,
    freeMemRatio: 0.625,
  };
  const ctrl = new AdaptiveConcurrencyController({
    clock: () => now,
    metricsProvider: () => hostMetrics,
    metricsTtlMs: 0,
    rateCooldownMs: 20_000,
    rampSuccessThreshold: 2,
    rampIntervalMs: 30_000,
    collectionYieldCap: 6,
  });

  // Full peak when idle
  let snap = ctrl.snapshot(24);
  assert.equal(snap.effective, 24);
  assert.equal(snap.mode, 'full');

  // Rate limit halves concurrency (24 -> 12) and starts cooldown
  snap = ctrl.recordThrottle({ ceiling: 24, isRateLimit: true, reason: 'HTTP 429 rate_limit' });
  assert.equal(snap.effective, 12);
  assert.equal(snap.mode, 'rate_limited');
  assert.equal(snap.cooldownRemainingMs, 20_000);

  // Second rate limit halves again (12 -> 6)
  snap = ctrl.recordThrottle({ ceiling: 24, isRateLimit: true, reason: '429' });
  assert.equal(snap.effective, 6);

  // Successes during cooldown do not ramp yet
  ctrl.recordSuccess(24);
  ctrl.recordSuccess(24);
  assert.equal(ctrl.effectiveLimit(24), 6);

  // After cooldown, 2 consecutive successes ramp +2 (6 -> 8)
  now += 25_000;
  ctrl.recordSuccess(24);
  snap = ctrl.recordSuccess(24);
  assert.equal(snap.effective, 8);
  assert.equal(snap.mode, 'ramping');

  // Collection busy yields down to 6
  ctrl.setCollectionBusy(true);
  snap = ctrl.snapshot(24);
  assert.equal(snap.effective, 6);
  assert.equal(snap.mode, 'collection_yield');
  ctrl.setCollectionBusy(false);

  // High host CPU pressure caps to 25% of ceiling (6)
  hostMetrics = {
    cpus: 8,
    load1m: 20,
    loadRatio: 2.5,
    totalMem: 16e9,
    availMem: 8e9,
    freeMemRatio: 0.5,
    eventLoopLagMs: 40,
  };
  snap = ctrl.snapshot(24);
  assert.equal(snap.effective, 6);
  assert.equal(snap.mode, 'host_pressure');

  // Event-loop lag caps concurrency even when host-wide loadRatio is low
  hostMetrics = {
    cpus: 8,
    load1m: 2,
    loadRatio: 0.25,
    totalMem: 16e9,
    availMem: 10e9,
    freeMemRatio: 0.62,
    eventLoopLagMs: 1500,
  };
  now += 5000;
  snap = ctrl.snapshot(24);
  assert.equal(snap.hostCap, 15);
  hostMetrics = { ...hostMetrics, eventLoopLagMs: 3500 };
  now += 5000;
  snap = ctrl.snapshot(24);
  assert.equal(snap.hostCap, 10);

  // Host recovers; steady successes climb all the way back to 24
  hostMetrics = {
    cpus: 8,
    load1m: 2,
    loadRatio: 0.25,
    totalMem: 16e9,
    availMem: 10e9,
    freeMemRatio: 0.625,
  };
  for (let i = 0; i < 20; i++) ctrl.recordSuccess(24);
  snap = ctrl.snapshot(24);
  assert.equal(snap.effective, 24);
  assert.equal(snap.mode, 'full');
});

test('sampleLargeTables keeps normal tables intact and samples oversized sheets with headers + summary rows', () => {
  const blocks = [
    { id: 'intro', type: 'paragraph', text: '大促明细表说明' },
    // Small table (10 rows): kept completely
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `small-r${i + 1}`,
      type: 'sheet-row',
      sheet: '规则汇总',
      row: i + 1,
      columnLabels: ['项目', '口径'],
      text: `规则 ${i + 1}`,
    })),
    // Oversized table (1000 rows): sampled
    ...Array.from({ length: 1000 }, (_, i) => ({
      id: `big-r${i + 1}`,
      type: 'sheet-row',
      sheet: '全量明细',
      row: i + 1,
      columnLabels: ['SKU', 'GMV', '备注'],
      text: i === 500 ? '全区合计：总 GMV 1200 万' : `SKU-${i + 1} | 100 | 正常`,
    })),
  ];
  const result = sampleLargeTables(
    { blocks },
    blocks.map(b => b.id),
    { sourceId: 'src-sheet', snapshotId: 'snap-1' }
  );
  assert.equal(result.largeTables.length, 1);
  assert.equal(result.largeTables[0].tableKey, '全量明细');
  assert.equal(result.largeTables[0].totalRows, 1000);
  assert.ok(
    result.largeTables[0].sampledRows < 150,
    'should compress 1000 rows to lightweight sample'
  );
  assert.ok(result.blockIds.includes('intro'), 'non-table block preserved');
  assert.ok(result.blockIds.includes('small-r10'), 'small table preserved in full');
  assert.ok(result.blockIds.includes('big-r1'), 'header row preserved');
  assert.ok(result.blockIds.includes('big-r501'), 'summary/total row preserved');
  assert.ok(result.blockIds.includes('big-r1000'), 'tail row preserved');
  assert.equal(result.gaps.length, 1);
  assert.equal(result.gaps[0].kind, 'large_table_sampled');
});

test('isRateLimitError and transientConnection recognize 429 and Chinese rate-limit messages', () => {
  assert.equal(isRateLimitError(new Error('HTTP 429 Too Many Requests')), true);
  assert.equal(isRateLimitError(new Error('模型上游限流，请稍后重试')), true);
  assert.equal(transientConnection(new Error('rate_limit_exceeded')), true);
  assert.equal(transientConnection(new Error('资料服务未返回有效版本清单')), true);
  assert.equal(transientConnection(Object.assign(new Error('bad gateway'), { status: 502 })), true);
  assert.equal(isRateLimitError(new Error('字段校验失败')), false);
});

test('BatchOrchestrator programRoute skips empty chats, respects deferPendingGaps, and defaults guardOversized off', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-auto-route-'));
  const store = new KnowledgeStore(dir);
  const agent = new KnowledgeAgent(
    store,
    { synchronize: async () => null },
    {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async () => ({ text: '' }),
    }
  );
  t.after(() => {
    agent.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const orchestrator = new BatchOrchestrator(agent, { recover: false });

  // Company-quota defaults on KnowledgeAgent
  assert.equal(agent.tokenBudget, 0);
  assert.equal(agent.turnLimit, 0);
  assert.equal(agent.threadTurnRotate, 8);

  const batch = {
    syncRunId: 'sync-1',
    deferPendingGaps: false,
    automaticSync: true,
    guardOversized: false,
    ontologyId: 'ops',
  };

  // Empty chat skipped at layer 1
  const emptyChat = orchestrator.programRoute(batch, {
    sourceId: 'chat-1',
    snapshotId: 'snap-c1',
    kind: 'chat',
    title: '空群',
    blockCount: 0,
    eligible: false,
  });
  assert.equal(emptyChat.route, 'skip');
  assert.equal(emptyChat.layer, 1);

  // When deferPendingGaps is off, readable doc with pending comments proceeds to extract
  const suppDoc = orchestrator.programRoute(batch, {
    sourceId: 'doc-1',
    snapshotId: 'snap-d1',
    kind: 'document',
    title: '场馆物料校验',
    blockCount: 300,
    pendingCount: 1,
    pendingItems: [{ itemType: 'document_comments' }],
    eligible: true,
  });
  assert.equal(suppDoc.route, 'extract');

  // When deferPendingGaps is on, non-embedded pending gap is deferred
  const bodyGapDoc = orchestrator.programRoute(
    { ...batch, deferPendingGaps: true },
    {
      sourceId: 'doc-2',
      snapshotId: 'snap-d2',
      kind: 'document',
      title: '未读完正文文档',
      blockCount: 50,
      pendingCount: 1,
      pendingItems: [{ itemType: 'new_version' }],
      eligible: true,
    }
  );
  assert.equal(bodyGapDoc.route, 'deferred');

  // Oversized doc is NOT deferred when guardOversized is false (new default)
  const bigDoc = orchestrator.programRoute(batch, {
    sourceId: 'doc-3',
    snapshotId: 'snap-d3',
    kind: 'document',
    title: '纸灯展执行手册',
    blockCount: 1200,
    imageCount: 105,
    pendingCount: 0,
    eligible: true,
  });
  assert.equal(bigDoc.route, 'extract');
});

test('ReviewedPublication quarantines permanently invalid 409 proposal so tick does not spin forever', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-auto-pub-'));
  const store = new KnowledgeStore(dir);
  store.mutate({
    operationId: 'test-create-ops',
    expectedGeneration: store.publication().generation,
    action: 'upsert',
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '运营本体',
      body: '## 已纳入业务\n\n纸灯展业务',
      constructionMode: 'manual',
    },
  });
  const agent = new KnowledgeAgent(
    store,
    { synchronize: async () => null },
    {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async () => ({ text: '' }),
    }
  );
  t.after(() => {
    agent.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.setPublicationPolicy('ops', true, false);
  const publisher = new ReviewedPublication(store, agent);

  let attempts = 0;
  let publishedIds = [];
  store.automaticPublicationPlan = () => [
    { id: 'bad-p', expectedHash: 'h-bad', recordIds: ['r-bad'] },
    { id: 'good-p', expectedHash: 'h-good', recordIds: ['r-good'] },
  ];
  store.orderPublicationChoices = (_o, choices) => choices;
  store.autoPublishReviewed = (_o, choices) => {
    attempts++;
    if (choices.some(c => c.id === 'bad-p')) {
      const err = new Error('请先用 read_organization 读完引用时的板块正文');
      err.status = 409;
      throw err;
    }
    publishedIds.push(...choices.map(c => c.id));
  };

  publisher.sync('ops');
  assert.deepEqual(publishedIds, ['good-p']);
  assert.equal(publisher.quarantinedEntries('ops').length, 1);
  const attemptsAfterFirst = attempts;

  // Second tick with unchanged DB signature must NOT re-attempt autoPublishReviewed
  publisher.sync('ops');
  assert.equal(attempts, attemptsAfterFirst, 'must not spin/retry quarantined 409 proposal');
  assert.match(store.publicationPolicy('ops').error, /已自动隔离 1 组/);
});

test('filterExtractionItems hides 0-block ineligible empty chats in pending and unextracted modes', () => {
  const items = [
    { id: 'c1', kind: 'chat', blockCount: 0, eligible: false, extractionStatus: 'updated' },
    { id: 'c2', kind: 'chat', blockCount: 12, eligible: true, extractionStatus: 'updated' },
    { id: 'd1', kind: 'document', blockCount: 50, eligible: true, extractionStatus: 'unextracted' },
    { id: 'd2', kind: 'document', blockCount: 50, eligible: true, extractionStatus: 'extracted' },
  ];
  assert.deepEqual(
    filterExtractionItems(items, 'pending').map(i => i.id),
    ['c2', 'd1']
  );
  assert.deepEqual(
    filterExtractionItems(items, 'unextracted').map(i => i.id),
    ['d1']
  );
  assert.equal(filterExtractionItems(items, 'all').length, 4);
});

test('BatchOrchestrator recover re-queues interrupted extraction runs but skips publication overview runs', t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-auto-recover-'));
  const store = new KnowledgeStore(dir);
  store.mutate({
    operationId: 'test-recover-ops',
    expectedGeneration: store.publication().generation,
    action: 'upsert',
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '运营本体',
      body: '## 已纳入业务\n\n纸灯展业务',
      constructionMode: 'manual',
    },
  });
  const agent = new KnowledgeAgent(
    store,
    { synchronize: async () => null },
    {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async () => ({ text: '' }),
    }
  );
  t.after(() => {
    agent.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  store.saveSource({ id: 'doc-1', ontologyId: 'ops', title: '测试资料' });
  const extRun = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-1'],
    trigger: 'manual',
  });
  store.setPublicationPolicy('ops', false, true);
  const pubRun = agent.repo.createRun(
    { ontologyId: 'ops', taskType: 'overview', overviewRepair: true },
    { trigger: 'publication', publishedGeneration: 7, overviewSince: 2 }
  );
  agent.repo.updateRun(extRun.id, { status: 'running' });
  agent.repo.updateRun(extRun.id, { status: 'interrupted' });
  agent.repo.updateRun(pubRun.id, { status: 'running' });
  agent.repo.updateRun(pubRun.id, { status: 'interrupted' });
  const batch = agent.repo.createBatch({
    ontologyId: 'ops',
    epoch: extRun.epoch || 0,
    status: 'partial',
  });
  const retry = (requestId, patch = {}) => {
    const run = agent.repo.createRun({
      ontologyId: 'ops',
      taskType: 'extract',
      sourceIds: ['doc-1'],
      requestId,
    });
    agent.repo.updateRun(run.id, {
      status: 'running',
      batchId: batch.id,
      repairRound: 3,
      attempt: 4,
      queuedAt: batch.updatedAt,
      autoRecoveryCount: 7,
      reviewReady: true,
      reviewChunkProgress: { done: 3 },
      ...patch,
    });
    return agent.repo.updateRun(run.id, { status: 'interrupted' });
  };
  const repair = retry('repair'),
    stale = retry('before', { queuedAt: '2000-01-01T00:00:00Z' }),
    capped = retry('max', { repairRecovery: { attempt: 4, count: 5 } }),
    revoked = retry('revoked', { revokedMaterial: true });
  agent.pump = async () => {};
  const orchestrator = new BatchOrchestrator(agent, { recover: false });
  orchestrator.recover();
  assert.equal(agent.repo.getRun(extRun.id).status, 'queued');
  assert.equal(agent.repo.getRun(pubRun.id).status, 'interrupted');
  const recovered = agent.repo.getRun(repair.id);
  assert.equal(recovered.status, 'queued');
  assert.equal(recovered.queuedAt, repair.queuedAt);
  assert.equal(recovered.reviewChunkProgress.done, 3);
  assert.deepEqual(recovered.repairRecovery, { attempt: 4, count: 1 });
  assert.equal(agent.repo.getBatch(batch.id).status, 'partial');
  for (const skipped of [stale, capped, revoked])
    assert.equal(agent.repo.getRun(skipped.id).status, 'interrupted');
  const publisher = new ReviewedPublication(store, agent);
  const policy = { dirty: 8, scheduled: 7, covered: 2, epoch: pubRun.epoch || 0 };
  const submitted = {
    ...pubRun,
    reviewReady: true,
    qualityReview: { verdict: 'running' },
    publishedGeneration: 7,
    overviewSince: 2,
    overviewInventoryVersion: 'exact',
    contract: { version: 7 },
    changes: [{ state: 'pending' }],
  };
  agent.overviewCorpus = () => ({ version: 'exact' });
  assert.equal(publisher.canResumeOverview(submitted, policy), true);
  assert.equal(publisher.canResumeOverview({ ...submitted, revokedMaterial: true }, policy), false);
  assert.equal(publisher.canResumeOverview({ ...submitted, reviewReady: false }, policy), false);
  agent.overviewCorpus = () => {
    throw Object.assign(Error('已变化'), { status: 409 });
  };
  assert.equal(publisher.canResumeOverview(submitted, policy), false);
});

test('agent.control stop transitions waiting runs to stopped so stale waiting runs can unblock lanes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-stop-waiting-'));
  const store = new KnowledgeStore(dir);
  store.mutate({
    operationId: 'test-stop-waiting-ops',
    expectedGeneration: store.publication().generation,
    action: 'upsert',
    record: {
      id: 'ops',
      kind: 'ontology',
      name: '运营本体',
      body: '## 已纳入业务\n\n纸灯展业务',
      constructionMode: 'manual',
    },
  });
  store.saveSource({ id: 'doc-w1', ontologyId: 'ops', title: '待停止测试资料' });
  const agent = new KnowledgeAgent(
    store,
    { synchronize: async () => null },
    {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async () => ({ text: '' }),
    }
  );
  t.after(() => {
    agent.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const run = agent.repo.createRun({
    ontologyId: 'ops',
    sourceIds: ['doc-w1'],
    trigger: 'manual',
  });
  agent.repo.updateRun(run.id, { status: 'running' });
  agent.repo.updateRun(run.id, { status: 'waiting', phase: '等待处理' });
  const stopped = await agent.control(run.id, { action: 'stop' });
  assert.equal(stopped.status, 'stopped');
});

test('首次断线复审等到重连时间后优先，连续重试按原队列，后续定时器不能推迟已有唤醒', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'luli-review-retry-'));
  const store = new KnowledgeStore(dir);
  store.publish([{ id: 'ops', kind: 'ontology', name: '运营本体', body: '' }]);
  let time = Date.now();
  const agent = new KnowledgeAgent(
    store,
    {},
    {
      codeRoot: process.cwd(),
      automatic: false,
      executor: async () => ({ text: '' }),
      clock: () => new Date(time),
    }
  );
  t.after(async () => {
    await agent.close();
    store.close();
  });
  const repo = agent.repo;
  const first = repo.createRun({ ontologyId: 'ops', requestId: 'ordinary' });
  const review = repo.createRun({ ontologyId: 'ops', requestId: 'pending-review' });
  repo.updateRun(review.id, {
    reviewReady: true,
    connectionRetries: 1,
    queuedAt: new Date(time + 1000).toISOString(),
    nextRetryAt: new Date(time + 6000).toISOString(),
  });
  assert.equal(agent.nextRunnable().id, first.id);
  const timer = agent.retryTimer;
  assert.ok(timer);
  agent.schedulePump(20000);
  assert.equal(agent.retryTimer, timer);
  time += 6500;
  assert.equal(agent.nextRunnable().id, review.id);
  repo.updateRun(review.id, { connectionRetries: 2 });
  assert.equal(agent.nextRunnable().id, first.id);
  repo.updateRun(review.id, { reviewReady: false, connectionRetries: 1 });
  assert.equal(agent.nextRunnable().id, first.id);
});
