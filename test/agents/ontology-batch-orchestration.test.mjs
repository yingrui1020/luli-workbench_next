import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { KnowledgeStore } from '../../src/workbench/knowledge/knowledge-store.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';
import { OntologySources } from '../../src/workbench/knowledge/ontology-sources.mjs';
import { KnowledgeAgent } from '../../src/workbench/agents/knowledge-agent.mjs';
import { BatchOrchestrator } from '../../src/workbench/agents/batch-orchestrator.mjs';
import { detailHistory } from '../../src/workbench/agents/agent-run-history.mjs';
import { recordChange } from '../../src/materials/store/catalog-state.mjs';
import { scheduleBusinessUpdates } from '../../src/workbench/knowledge/business-scope.mjs';

function virtualNetwork(t) {
  const servers = new Map(),
    original = http.createServer;
  let nextPort = 19000;
  t.mock.method(http, 'createServer', handler => {
    const server = original(handler);
    server.listen = (port, host, ready) => {
      port ||= nextPort++;
      server.address = () => ({ address: host, port });
      servers.set(String(port), handler);
      ready?.();
      return server;
    };
    server.close = done => done?.();
    return server;
  });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const address = new URL(url);
    const handler = servers.get(address.port);
    if (!handler) throw Error('Unknown virtual port');
    const req = Readable.from(options.body ? [Buffer.from(options.body)] : []);
    req.method = options.method || 'GET';
    req.url = address.pathname + address.search;
    req.socket = { localPort: Number(address.port), remoteAddress: '127.0.0.1' };
    req.headers = { host: address.host, ...Object.fromEntries(new Headers(options.headers)) };
    let status, headers;
    let response;
    await handler(req, {
      setHeader(key, value) {
        (headers ??= {})[key] = value;
      },
      writeHead(code, values) {
        status = code;
        headers = { ...headers, ...values };
      },
      end(value) {
        response = new Response(value, { status, headers });
      },
    });
    if (!response) throw Error('No virtual HTTP response for ' + address.pathname);
    return response;
  });
}

const block = (id, text, extra) => ({ id, text, type: 'paragraph', ...extra });
const message = (id, date, extra = {}) =>
  block(id, '业务消息 ' + id, {
    type: 'message',
    messageId: id,
    createdAt: '2026-11-' + date + 'T00:00:00Z',
    ...extra,
  });

function saveMaterial(
  service,
  id,
  blocks,
  { day = '20', kind = 'document', versionBump = 'initial', title = id } = {}
) {
  const previous = service.store.getSource(id);
  const source = { id, title, kind, capturedAt: '2026-11-' + day + 'T12:00:00Z' };
  const saved = service.store.saveSource(source, { source, blocks, media: [], people: [] });
  service.store.recordVersion(id, saved.snapshotId, {
    versionLabel: versionBump === 'minor' ? 'V1.1' : versionBump === 'major' ? 'V2' : 'V1',
    versionBump,
    versionReason: '本次验收',
  });
  if (!previous)
    service.registry.setSource({ id, version: 0, role: 'current' }, { actor: 'human' });
  return { sourceId: id, snapshotId: saved.snapshotId, title, kind };
}

function writeKnowledge(store, record) {
  return store.mutate({
    action: 'upsert',
    operationId: randomUUID(),
    expectedGeneration: store.publication().generation,
    record,
  });
}

async function until(check) {
  for (let i = 0; i < 200; i++) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  throw Error('Timed out waiting for batch progress');
}

async function readAndFinish({ run, tool }) {
  for (const version of run.sourceVersions) {
    let offset = 0;
    do {
      const page = await tool('read_source', {
        sourceId: version.id,
        snapshotId: version.snapshotId,
        offset,
      });
      offset = page.nextOffset;
    } while (offset != null);
  }
  await tool('finish', {
    summary: '已核对冻结原文',
    sourceCoverage: [...new Set(run.sourceVersions.map(version => version.id))].map(sourceId => ({
      sourceId,
      summary: '已核对本次原文',
    })),
  });
  return { text: '实际回合回复' };
}

async function fixture(t, { executor, reviewer, publish } = {}) {
  virtualNetwork(t);
  const root = mkdtempSync(join(tmpdir(), 'luli-batch-'));
  const service = await startDataService({ root: join(root, 'shared'), automatic: false });
  service.registry.setPolicy({
    kind: 'chat',
    version: 1,
    patch: { range: { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' } },
  });
  const client = new DataClient({
    url: 'http://127.0.0.1:' + service.port,
    root: service.store.root,
  });
  const mirror = new MaterialMirror(join(root, 'ontology'), client);
  await mirror.refresh();
  const store = new KnowledgeStore(join(root, 'ontology'), { dataAccessor: mirror });
  writeKnowledge(store, {
    id: 'ops',
    kind: 'ontology',
    name: '纸灯展',
    body: '业务指南',
    constructionMode: 'manual',
  });
  const sources = new OntologySources(store, client);
  const agent = new KnowledgeAgent(store, sources, {
    codeRoot: process.cwd(),
    automatic: false,
    executor:
      executor || (async args => (args.stage === 'execute' ? readAndFinish(args) : { text: '{}' })),
    reviewer,
  });
  const orchestrator = new BatchOrchestrator(agent, { publish });
  t.after(async () => {
    await agent.close();
    store.close();
    await service.close();
  });
  const select = async (items, patch = {}) => {
    await sources.synchronize();
    const records = await orchestrator.extraction.recordCatalog({
      ontologyId: 'ops',
      ids: items.map(item => item.sourceId + '~' + item.snapshotId),
      limit: 100,
    });
    const materialSelection = items.map(item => {
      const record = records.items.find(
        row => row.sourceId === item.sourceId && row.snapshotId === item.snapshotId
      );
      assert.ok(record, JSON.stringify(item));
      return {
        sourceId: item.sourceId,
        snapshotId: item.snapshotId,
        versionToken: record.versionToken,
        ...(item.range && { range: item.range }),
      };
    });
    return {
      ontologyId: 'ops',
      instruction: '核实本次业务安排',
      requestId: randomUUID(),
      expectedGeneration: store.publication().generation,
      confirmSourceScope: true,
      materialSelection,
      ...patch,
    };
  };
  const settle = id =>
    until(() => {
      const batch = agent.repo.getBatch(id);
      return ['completed', 'failed', 'partial', 'stopped'].includes(batch.status) && batch;
    });
  return { service, client, mirror, store, sources, agent, orchestrator, select, settle };
}

test('自动拆批按配置实际并发，核完才汇总，单一队列和请求重试保持兼容', async t => {
  const gate = Promise.withResolvers();
  const calls = [],
    reviews = [],
    publications = [];
  let active = 0,
    peak = 0;
  const { service, agent, orchestrator, select, settle } = await fixture(t, {
    executor: async args => {
      calls.push(args.stage);
      if (args.stage !== 'execute') return { text: JSON.stringify({ summary: '本批已汇总' }) };
      peak = Math.max(peak, ++active);
      try {
        await gate.promise;
        return await readAndFinish(args);
      } finally {
        active--;
      }
    },
    reviewer: async (_agent, run) => {
      reviews.push(run.id);
      return { verdict: 'passed', summary: '独立核对完成' };
    },
    publish: id => publications.push(id),
  });
  t.after(() => gate.resolve());
  const items = ['入口', '巡查', '指引'].map((title, index) =>
    saveMaterial(service, 'part-' + index, [block('p', title)], { title })
  );
  agent.repo.saveAgent('ontology-coordinator', { rules: { concurrencyLimit: 2 } });
  const input = await select(items);
  const created = await orchestrator.createManualBatch(input);
  try {
    await until(() => active === 2);
    assert.deepEqual(calls, ['prep', 'execute', 'execute']);
    assert.equal(agent.repo.getBatch(created.batchId).wrapRunId, undefined);
  } finally {
    gate.resolve();
  }
  const batch = await settle(created.batchId);
  assert.equal(batch.status, 'completed', JSON.stringify(batch.prepSummary));
  assert.equal(batch.concurrency, 2);
  assert.equal(batch.laneRunIds.length, 3);
  assert.equal(reviews.length, 3);
  assert.equal(peak, 2);
  assert.equal(calls.at(-1), 'wrap');
  assert.deepEqual(publications, ['ops']);
  assert.equal((await orchestrator.createManualBatch(input)).batchId, batch.id);
  const run = agent.repo.getRun(batch.laneRunIds[0]);
  const history = detailHistory(agent.repo, run, {
    phase: run.phase,
    changes: run.changes,
    tokenUsage: agent.repo.tokens.summary(run),
  });
  const call = history.calls.find(item => item.stage === 'execute');
  assert.deepEqual(
    call.turns.map(turn => turn.kind),
    ['prompt', 'tool', 'tool', 'reply']
  );
  assert.equal(call.effort, run.definition.effort);
  const singleInput = await select(
    items.map((_, index) => saveMaterial(service, 'single-' + index, [block('p', '新原文')])),
    { concurrencyMode: 'single' }
  );
  const single = await orchestrator.createManualBatch(singleInput);
  const done = await settle(single.batchId);
  assert.equal(done.status, 'completed');
  assert.equal(done.concurrency, 1);
  assert.equal(orchestrator.runIds(done).length, 1);
  assert.equal(done.prepRunId, undefined);
  assert.equal(done.wrapRunId, undefined);
});

test('采集交接四层分流，旧引文刷版并保留历史，敏感改动带入表头和删除原句', async t => {
  const inspected = [];
  const { service, store, agent, sources, client, orchestrator, select, settle } = await fixture(
    t,
    {
      executor: async args => {
        if (args.stage === 'prep') {
          assert.doesNotMatch(args.prompt, /删除原始段落|保证金 300 元/);
          const key = args.prompt.match(/"key":"(office~[^"]+)"/)?.[1];
          return {
            text: JSON.stringify({
              items: key ? [{ key, outside: true, reason: '办公室保洁与纸灯展无关' }] : [],
            }),
          };
        }
        if (args.stage === 'wrap') return { text: '{"summary":"已聚合泳道结论"}' };
        if (args.stage === 'light') {
          assert.match(args.prompt, /志愿者服物台/);
          return { text: '{"equivalent":true,"reason":"校正服务台的错别字"}' };
        }
        for (const version of args.run.sourceVersions) {
          if (!version.beforeAfter?.changed.length) continue;
          const diff = await args.tool('read_material_diff', {
            sourceId: version.id,
            snapshotId: version.snapshotId,
          });
          const prior = await args.tool('read_source', {
            sourceId: version.id,
            snapshotId: version.previousSnapshotId,
            all: true,
          });
          assert.ok(prior.items.every(item => ['header', 'row', 'removed'].includes(item.blockId)));
          inspected.push(JSON.stringify(diff.items));
        }
        return readAndFinish(args);
      },
    }
  );
  const oldTypo = saveMaterial(service, 'typo', [block('original', '志愿者服物台')]);
  const header = block('header', '报名项目 | 金额（元）', {
    tableId: 'table',
    row: 1,
    heading: '招募政策',
  });
  const row = amount =>
    block('row', '保证金 ' + amount + ' 元', { tableId: 'table', row: 2, heading: '招募政策' });
  const oldFee = saveMaterial(service, 'fee', [header, row(200), block('removed', '删除原始段落')]);
  const zero = saveMaterial(service, 'same', [block('b', '已发布流程')]);
  await settle(
    (
      await orchestrator.createManualBatch(
        await select([oldTypo, oldFee, zero], { concurrencyMode: 'single' })
      )
    ).batchId
  );
  writeKnowledge(store, {
    id: 'desk',
    kind: 'concept',
    ontologyId: 'ops',
    name: '志愿者服务台',
    body: '志愿者使用服务台',
    evidence: [{ ...oldTypo, blockId: 'original', quote: '志愿者服物台' }],
  });
  await sources.synchronize();
  writeKnowledge(store, {
    id: 'lantern-business',
    kind: 'concept',
    ontologyId: 'ops',
    name: '纸灯展业务',
    body: '',
  });
  writeKnowledge(store, {
    id: 'ops',
    body: '## 已纳入业务\n\n[纸灯展业务](knowledge:lantern-business)',
    continuousFrom: store.data.state.manifest.cursor,
  });
  const items = [
    saveMaterial(service, 'typo', [block('original', '志愿者服务台')], {
      versionBump: 'minor',
      day: '21',
    }),
    saveMaterial(service, 'fee', [header, row(300)], { versionBump: 'minor', day: '21' }),
    { ...zero, zeroContentChange: true },
    saveMaterial(service, 'deferred', [block('p', '原图待补')]),
    saveMaterial(service, 'fresh', [block('p', '新资料原文')]),
    saveMaterial(service, 'office', [block('p', '办公室保洁')], { title: '办公场地保洁' }),
  ];
  service.store.sync.register('deferred', {
    origin: 'full_check_missing',
    itemType: 'document_comments',
    scopeKey: 'comments',
    label: '待补评论',
    detail: { part: 'comments' },
  });
  const sync = addCollection(service, 'handoff', items);
  await sources.synchronize();
  await orchestrator.consumeCollectionChanges();
  const batch = await settle(agent.repo.findBatchBySyncRun(sync.id).id);
  assert.equal(batch.status, 'completed', JSON.stringify(batch.prepSummary));
  const decisions = Object.fromEntries(
    batch.prepSummary.decisions.map(item => [item.sourceId, item])
  );
  assert.equal(decisions.same.layer, 1);
  assert.equal(decisions.typo.layer, 2);
  assert.equal(decisions.fee.layer, 3);
  assert.equal(decisions.fresh.layer, 4);
  assert.equal(decisions.deferred.route, 'deferred');
  assert.match(decisions.office.reason, /范围外/);
  assert.equal(store.hasSource('ops', 'office'), false);
  assert.equal(store.hasSource('ops', 'deferred'), false);
  assert.equal(batch.lightRunIds.length, 1);
  assert.match(inspected.join(''), /删除原始段落/);
  assert.match(inspected.join(''), /招募政策/);
  assert.match(inspected.join(''), /报名项目/);
  assert.match(inspected.join(''), /保证金 200 元/);
  assert.match(inspected.join(''), /保证金 300 元/);
  const evidence = store.snapshot.records.find(record => record.id === 'desk').evidence;
  assert.deepEqual(
    evidence.map(item => item.quote),
    ['志愿者服物台', '志愿者服务台']
  );
  assert.equal(
    (await client.request('/v1/collection-task?id=' + sync.id)).step2.status,
    'completed'
  );
  const cursor = agent.repo.metadata('ontology-collection-step1-cursor');
  await orchestrator.consumeCollectionChanges();
  assert.equal(agent.repo.findBatchBySyncRun(sync.id).id, batch.id);
  assert.equal(agent.repo.metadata('ontology-collection-step1-cursor'), cursor);
  await scheduleBusinessUpdates(agent);
  assert.equal(
    agent.repo.listRuns({ limit: 100 }).filter(run => run.trigger === 'business_update').length,
    0
  );
});

test('同源多版本顺序执行，小修订语义变化时转入正式提炼', async t => {
  const seen = [];
  const { service, agent, orchestrator, select, settle } = await fixture(t, {
    executor: async args => {
      seen.push({
        stage: args.stage,
        source: args.run.sourceIds,
        snapshots: args.run.sourceVersions,
      });
      if (args.stage === 'light') return { text: '{"equivalent":false,"reason":"业务对象改变"}' };
      if (args.stage !== 'execute') return { text: '{}' };
      return readAndFinish(args);
    },
  });
  const baseline = saveMaterial(service, 'revised', [block('p', '灯展东门')]);
  await settle((await orchestrator.createManualBatch(await select([baseline]))).batchId);
  seen.length = 0;
  const minor = saveMaterial(service, 'revised', [block('p', '灯展西门')], {
    day: '21',
    versionBump: 'minor',
  });
  const next = saveMaterial(service, 'revised', [block('p', '灯展南门')], {
    day: '22',
    versionBump: 'major',
  });
  const unrelated = saveMaterial(service, 'other', [block('p', '巡查安排')]);
  const batch = await settle(
    (await orchestrator.createManualBatch(await select([next, unrelated, minor]))).batchId
  );
  assert.equal(batch.status, 'completed', batch.error);
  const forSource = seen.filter(
    call => call.source.includes('revised') && ['execute', 'light'].includes(call.stage)
  );
  assert.deepEqual(
    forSource.map(call => call.stage),
    ['light', 'execute', 'execute']
  );
  assert.deepEqual(
    forSource
      .filter(call => call.stage === 'execute')
      .map(call => [call.snapshots[0].previousSnapshotId, call.snapshots[0].snapshotId]),
    [
      [baseline.snapshotId, minor.snapshotId],
      [minor.snapshotId, next.snapshotId],
    ]
  );
  assert.equal(agent.repo.sourceState('ops', 'revised').snapshot_id, next.snapshotId);
});

test('群聊仅补新消息和漏存消息，自动携带回复原句并推进水位', async t => {
  const versions = [];
  const { service, agent, orchestrator, select, settle } = await fixture(t, {
    executor: async args => {
      versions.push(args.run.sourceVersions);
      return readAndFinish(args);
    },
  });
  const first = saveMaterial(service, 'chat', [message('earlier', '10'), message('anchor', '11')], {
    kind: 'chat',
  });
  await settle((await orchestrator.createManualBatch(await select([first]))).batchId);
  assert.equal(agent.repo.getWatermark('ops', 'chat').lastMessageId, 'anchor');
  const second = saveMaterial(
    service,
    'chat',
    [
      message('earlier', '10'),
      message('missing', '09'),
      message('anchor', '11'),
      message('newest', '12', { replyTo: 'anchor' }),
    ],
    { kind: 'chat', day: '21' }
  );
  const batch = await settle(
    (await orchestrator.createManualBatch(await select([second]))).batchId
  );
  assert.equal(batch.status, 'completed');
  assert.deepEqual(new Set(versions.at(-1)[0].blockIds), new Set(['missing', 'anchor', 'newest']));
  assert.equal(agent.repo.getWatermark('ops', 'chat').lastMessageId, 'newest');
  const selection = await select([
    { ...second, range: { from: '2026-11-10T00:00:00Z', to: '2026-11-11T00:00:00Z' } },
  ]);
  await settle((await orchestrator.createManualBatch(selection)).batchId);
  assert.deepEqual(versions.at(-1)[0].blockIds, ['earlier']);
  assert.equal(agent.repo.getWatermark('ops', 'chat').lastMessageId, 'newest');
});

function addCollection(service, id, step1Items, { phase = 'completed', status = 'pending' } = {}) {
  const task = {
    id,
    requestId: id,
    runType: 'manual',
    phase,
    reason: '验收后的资料更新',
    items: [],
    step1Items,
    step2: {
      enabled: true,
      ontologyId: 'ops',
      concurrencyMode: 'auto',
      deferPendingGaps: true,
      status,
      batchId: null,
    },
    createdAt: new Date().toISOString(),
  };
  service.store.db
    .prepare('INSERT INTO scoped_collection_tasks VALUES(?,?,?,?)')
    .run(id, id, id, JSON.stringify(task));
  if (phase === 'completed' && status === 'pending')
    recordChange(service.store.db, 'sync.step1_completed', id, {
      syncRunId: id,
      step2: task.step2,
      items: step1Items,
    });
  return task;
}

test('停止一条泳道和整批时保留资料，采集步骤单独取消、恢复与补发', async t => {
  const gate = Promise.withResolvers();
  const { service, client, agent, orchestrator, select, settle } = await fixture(t, {
    executor: async args => {
      if (args.stage !== 'execute') return { text: '{}' };
      await gate.promise;
      if (!args.control.stopped) return readAndFinish(args);
    },
  });
  const items = ['one', 'two'].map(id => saveMaterial(service, id, [block('p', '原文 ' + id)]));
  try {
    const batch = (await orchestrator.createManualBatch(await select(items))).batch;
    const running = await until(() => {
      const current = agent.repo.getBatch(batch.id);
      return current.laneRunIds.length === 2 && current;
    });
    const [first, second] = running.laneRunIds;
    const stoppedLane = await orchestrator.controlBatch(batch.id, {
      action: 'stop_lane',
      runId: first,
    });
    assert.equal(stoppedLane.wrapStatus, 'cancelled');
    assert.equal(agent.repo.getRun(first).status, 'stopped');
    assert.notEqual(agent.repo.getRun(second).status, 'stopped');
    const stopped = await orchestrator.controlBatch(batch.id, { action: 'stop' });
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.wrapRunId, undefined);
    addCollection(service, 'active-sync', items, { phase: 'running' });
    const control = action => orchestrator.controlFollowUp({ syncRunId: 'active-sync', action });
    assert.equal((await control('cancel')).step2.status, 'cancelled');
    assert.equal((await control('restore')).step2.status, 'pending');
    await control('cancel');
    const task = await client.request('/v1/collection-task?id=active-sync');
    service.store.db
      .prepare('UPDATE scoped_collection_tasks SET payload=? WHERE id=?')
      .run(JSON.stringify({ ...task, phase: 'completed' }), task.id);
    const launched = await control('launch');
    assert.equal(launched.step2.status, 'running');
    assert.equal(launched.batch.syncRunId, task.id);
    assert.equal((await control('stop')).step2.status, 'stopped');
    const finalTask = await client.request('/v1/collection-task?id=active-sync');
    assert.deepEqual(finalTask.step1Items, items);
    assert.equal((await settle(launched.batchId)).status, 'stopped');
  } finally {
    gate.resolve();
  }
});

test('REST 契约与 Codex 实际协议留痕，跨回合区分提示词、工具、回复及审查强度', async t => {
  virtualNetwork(t);
  const root = mkdtempSync(join(tmpdir(), 'luli-batch-http-'));
  const service = await startDataService({ root: join(root, 'shared'), automatic: false });
  t.after(() => service.close());
  const material = saveMaterial(service, 'http-doc', [block('p', '现场验收已完成')]);
  saveMaterial(service, 'http-stop', [block('p', '停止时保留原文')]);
  addCollection(service, 'http-collection', [material], { phase: 'running' });
  const appRoot = join(root, 'workbench');
  const seed = new KnowledgeStore(appRoot);
  writeKnowledge(seed, {
    id: 'http-ops',
    kind: 'ontology',
    name: '验收本体',
    body: '现场验收',
    constructionMode: 'manual',
  });
  seed.close();
  const fake = join(root, 'codex-fixture.cjs');
  writeFileSync(
    fake,
    '#!' +
      process.execPath +
      '\n' +
      String.raw`
const { createInterface } = require('node:readline');
const { randomUUID } = require('node:crypto');
const threadId = randomUUID();
let tools = [], seq = 0, turnId, evidence, model, calls = 0;
const pending = new Map();
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id, result) => send({ id, result });
const event = (method, params) => send({ method, params: { ...params, threadId, turnId } });
function tool(name, args) {
  const id = 'tool-' + ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method: 'item/tool/call', params: {
      threadId, turnId, callId: id, tool: name, arguments: args,
    }});
  });
}
function complete(text, status = 'completed') {
  const total = { totalTokens: calls * 14, inputTokens: calls * 10, outputTokens: calls * 4 };
  event('thread/tokenUsage/updated', { tokenUsage: { total, last: total } });
  if (text) event('item/completed', { item: { type: 'agentMessage', text } });
  event('turn/completed', { turn: { id: turnId, status } });
}
async function execute(prompt) {
  if (prompt.includes('等待停止')) return;
  if (tools.includes('submit_review')) {
    await tool('read_candidates', {});
    await tool('submit_review', {
      verdict: 'changes_requested', summary: '独立审查回复',
      checks: ['scope','evidence','coverage','meaning','time','conflicts'].map(criterion => ({
        criterion, status: 'passed', reason: '已核对本次依据',
      })),
      findings: [{ severity: 'blocking', description: '仍需核对适用范围', proposalIds: [] }],
    });
    complete('审查会话实际回复');
  } else if (prompt.includes('局部返工')) {
    await tool('finish', { summary: '保留候选供复审', sourceCoverage: [{ sourceId: 'http-doc', summary: '已补核范围' }] });
    complete('返工会话实际回复');
  } else if (calls === 1) {
    const page = await tool('read_source', { sourceId: 'http-doc', apiKey: 'fixture-secret-marker' });
    evidence = { sourceId: page.sourceId, snapshotId: page.snapshotId, blockId: 'p', quote: '现场验收已完成' };
    complete('第一轮已读原文');
  } else {
    await tool('submit_changes', {
      records: [{ id: 'http-object', kind: 'concept', ontologyId: 'http-ops',
        name: '现场验收', body: '现场验收已完成', fields: {}, evidence: [evidence] }],
      reason: '原文记录了验收结果',
    });
    await tool('finish', { summary: '已提交依据', sourceCoverage: [{ sourceId: 'http-doc', summary: '已阅读验收原文' }] });
    complete('第二轮已保存候选');
  }
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    const value = JSON.parse(result.contentItems[0].text);
    if (result.success) request.resolve(value);
    else request.reject(Error(value.error));
    return;
  }
  if (id === undefined) return;
  if (method === 'account/read') return reply(id, { account: { type: 'chatgpt' } });
  if (method === 'model/list') return reply(id, { data: [
    { id: 'gpt-6.1-sol', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] },
    { id: 'review-fixture', supportedReasoningEfforts: [{ reasoningEffort: 'max' }] },
  ] });
  if (method === 'thread/start') {
    tools = params.dynamicTools.map(tool => tool.name);
    model = params.model;
    return reply(id, { thread: { id: threadId }, model, reasoningEffort: 'high' });
  }
  if (method === 'turn/start') {
    turnId = randomUUID();
    calls++;
    reply(id, { turn: { id: turnId } });
    event('turn/started', { turn: { id: turnId } });
    execute(params.input[0].text).catch(error => {
      event('error', { error: { message: error.message } });
      complete('', 'failed');
    });
    return;
  }
  if (method === 'turn/interrupt') {
    reply(id, {});
    complete('', 'interrupted');
    return;
  }
  reply(id, {});
});
`,
    { mode: 0o755 }
  );
  const env = {
    LULI_DATA_ROOT: appRoot,
    LULI_MATERIAL_ROOT: service.store.root,
    LULI_DATA_SERVICE_URL: 'http://127.0.0.1:' + service.port,
    LULI_AUTOMATION_DISABLED: '1',
    LULI_CODEX_BIN: fake,
    LULI_CONFIG_FILE: join(root, 'no-local-config'),
    PORT: '19420',
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const signals = ['SIGTERM', 'SIGINT', 'disconnect'];
  const listeners = new Map(signals.map(name => [name, process.listeners(name)]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [name, before] of listeners)
      for (const fn of process.listeners(name).filter(fn => !before.includes(fn)))
        process.removeListener(name, fn);
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  await import('../../server.mjs');
  const base = 'http://127.0.0.1:19420';
  const get = async path => {
    const result = await fetch(base + path);
    assert.equal(result.status, 200, await result.clone().text());
    return result.json();
  };
  const workspace = await get('/api/agent/workspace?ontology=http-ops');
  const post = async (path, input, expected = 200) => {
    const result = await fetch(base + path, {
      method: 'POST',
      headers: { 'x-luli-session': workspace.session, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
    assert.equal(result.status, expected, await result.clone().text());
    return result.json();
  };
  const directory = await get('/api/agents');
  assert.equal(directory.agents.length, 6);
  assert.equal(workspace.agents.length, 6);
  assert.ok(directory.ontologies.some(record => record.id === 'http-ops'));
  const reviewer = directory.agents.find(item => item.id === 'independent-reviewer');
  const input = {
    id: reviewer.id,
    expectedVersion: reviewer.version,
    name: '事实审查员',
    role: '核对原文与期限',
    modelMode: 'override',
    model: 'review-fixture',
    effort: 'max',
    rules: { maxReworkRounds: 1 },
  };
  const changed = await post('/api/agents/save', input);
  assert.equal(changed.agent.role, input.role);
  assert.equal(changed.agents.length, 6);
  await post('/api/agents/save', input, 409);
  await post(
    '/api/agents/save',
    { id: reviewer.id, modelMode: 'override', model: 'missing-model', effort: 'max' },
    400
  );
  const modelSettings = await get('/api/agent/models');
  assert.equal(modelSettings.agents.length, 6);
  assert.equal(modelSettings.agents.find(item => item.id === reviewer.id).model, 'review-fixture');
  const launch = async (sourceId, instruction) => {
    const page = await get('/api/ontology/materials?ontology=http-ops&records=1');
    const record = page.items.find(item => item.sourceId === sourceId);
    assert.equal(record.versionLabel, 'V1');
    return post(
      '/api/agent/run',
      {
        ontologyId: 'http-ops',
        requestId: randomUUID(),
        confirmSourceScope: true,
        expectedGeneration: page.generation,
        concurrencyMode: 'single',
        instruction,
        materialSelection: [
          { sourceId, snapshotId: record.snapshotId, versionToken: record.versionToken },
        ],
      },
      202
    );
  };
  const first = await launch('http-doc', '核对验收文档');
  assert.ok(first.id && first.batchId);
  assert.equal(first.batch.id, first.batchId);
  const readBatch = id => get('/api/agent/batch?id=' + id);
  let view;
  for (let i = 0; i < 160; i++) {
    view = await readBatch(first.batchId);
    if (!['queued', 'running'].includes(view.status)) break;
    await delay(15);
  }
  assert.equal(
    view.status,
    'partial',
    JSON.stringify(view.steps.step2Runs.map(row => row.summary))
  );
  const [execution, review, repair, reReview] = view.steps.step2Runs;
  assert.equal(view.steps.step2Runs.length, 4);
  assert.equal(execution.calls.length, 2);
  assert.equal(review.calls.length, 1);
  assert.equal(repair.calls.length, 1);
  assert.equal(reReview.calls.length, 1);
  assert.equal(review.calls[0].effort, 'max');
  assert.equal(review.calls[0].model, 'review-fixture');
  assert.notEqual(review.call.threadId, execution.call.threadId);
  assert.deepEqual(
    execution.calls[0].turns.map(turn => turn.kind),
    ['prompt', 'tool', 'reply']
  );
  assert.deepEqual(
    execution.calls[1].turns.map(turn => turn.kind),
    ['prompt', 'tool', 'tool', 'reply']
  );
  assert.deepEqual(
    review.calls[0].turns.map(turn => turn.kind),
    ['prompt', 'tool', 'tool', 'reply']
  );
  assert.doesNotMatch(JSON.stringify(view), /fixture-secret-marker/);
  assert.equal(repair.calls[0].effort, 'high');
  assert.equal(reReview.calls[0].effort, 'max');
  assert.equal(view.totalTokens, 70);
  const index = await get(
    '/api/agent/batches?ontology=http-ops&source=single&status=completed&q=http-doc'
  );
  assert.equal(index.batches[0].id, first.batchId);
  assert.equal(index.batches[0].doneCount, 1);
  assert.equal(index.batches[0].totalCount, 1);
  assert.ok(!index.legacyRuns.some(run => run.id === first.id));
  const second = await launch('http-stop', '等待停止');
  const stopped = await post('/api/agent/batch/control', { id: second.batchId, action: 'stop' });
  assert.equal(stopped.status, 'stopped');
  const cancel = await post('/api/materials/sync/step2', {
    syncRunId: 'http-collection',
    action: 'cancel',
  });
  assert.equal(cancel.step2.status, 'cancelled');
  const restore = await post('/api/materials/sync/step2', {
    syncRunId: 'http-collection',
    action: 'restore',
  });
  assert.equal(restore.step2.status, 'pending');
});
