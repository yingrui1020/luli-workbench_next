import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { startDataService } from '../../src/materials/store/data-service.mjs';

const followUp = {
  enabled: true,
  ontologyId: null,
  concurrencyMode: 'auto',
  deferPendingGaps: true,
  updateOverview: false,
  guardOversized: false,
  maxAutoBlocks: 800,
  maxAutoImages: 30,
};
const monday = Date.parse('2026-11-23T00:00:00Z');
const document = title => ({ title, url: 'https://example.larkoffice.com/docx/' + title });
const gap = scopeKey => ({
  origin: 'full_check_missing',
  itemType: 'document_comments',
  scopeKey,
  label: '缺少评论',
  detail: { part: 'comments', reason: '检查发现缺少评论' },
});
const capture = (item, { revision = 1, text = '纸灯展入口设在左侧', title } = {}) => ({
  identity: item.source.identity,
  normalized: {
    source: { title: title || item.source.title, revision, coverage: { complete: true } },
    blocks: [{ id: 'p1', type: 'p', text }],
  },
});

async function fixture(t, { local, revision = () => 1, probe } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-material-followup-'));
  const makeServer = http.createServer;
  // Exercise the production HTTP handler in environments that prohibit binding a port.
  const bind = t.mock.method(http, 'createServer', listener => {
    const server = makeServer(listener);
    server.listen = (_port, _host, ready) => ready();
    server.address = () => ({ port: 19481 });
    return server;
  });
  let service;
  try {
    service = await startDataService({
      root,
      automatic: false,
      documentChecker: source => ({
        identity: source.identity,
        revision: revision(),
        checkedAt: new Date().toISOString(),
      }),
      checkProbe:
        probe ||
        (({ source }) => ({
          identity: source.identity,
          revision: revision(),
          modifiedAt: '2026-11-22T00:00:00Z',
        })),
      collectionExecutors: {
        local: local || (({ item }) => capture(item, { revision: revision() })),
      },
    });
  } finally {
    bind.mock.restore();
  }
  t.after(() => service.close());
  const token = readFileSync(join(root, 'runtime', 'service-token'), 'utf8').trim();
  const handler = service.server.listeners('request')[0];
  async function request(url, input, { status = 200, session } = {}) {
    const req = Readable.from(input === undefined ? [] : [JSON.stringify(input)]);
    req.url = url;
    req.method = input === undefined ? 'GET' : 'POST';
    req.headers = {
      host: `127.0.0.1:${service.port}`,
      ...(url.startsWith('/v1/') && { authorization: 'Bearer ' + token }),
      ...(session && { 'x-luli-data-session': session }),
    };
    let actual, result;
    await handler(req, {
      writeHead(code) {
        actual = code;
      },
      end(value) {
        result = JSON.parse(value);
      },
    });
    assert.equal(actual, status, result?.error || result?.status);
    return result;
  }
  return {
    ...service,
    request,
    update: (input, options) => request('/v1/source/update', input, { status: 202, ...options }),
    detail: id => request('/v1/collection-task?id=' + id),
    step2: (id, action, input = {}, options) =>
      request('/v1/collection-task/step2', { id, action, ...input }, options),
    events: async () => (await request('/v1/changes?limit=500')).items,
  };
}

test('定时整理配置读取兼容旧设置，写入校验四个字段并保留原有计划', async t => {
  const { request, store } = await fixture(t);
  const path = '/v1/sync-settings';
  const defaults = await request(path);
  assert.deepEqual(defaults.ontologyFollowUp, followUp);
  store.db.exec("UPDATE sync_settings SET payload=json_remove(payload,'$.ontologyFollowUp')");
  assert.deepEqual((await request(path)).ontologyFollowUp, followUp);
  const saved = await request(path, {
    version: defaults.version,
    ontologyFollowUp: { enabled: false, ontologyId: 'lantern', concurrencyMode: 'single' },
  });
  const expected = {
    ...followUp,
    enabled: false,
    ontologyId: 'lantern',
    concurrencyMode: 'single',
  };
  assert.deepEqual(saved.ontologyFollowUp, expected);
  assert.deepEqual((await request(path)).ontologyFollowUp, expected);
  assert.deepEqual(saved.schedule, defaults.schedule);
  assert.deepEqual(saved.checkStrategy, defaults.checkStrategy);
  const changed = await request(path, {
    version: saved.version,
    ontologyFollowUp: {
      ontologyId: null,
      deferPendingGaps: false,
      guardOversized: false,
      maxAutoBlocks: 1200,
      maxAutoImages: 50,
    },
  });
  assert.deepEqual(changed.ontologyFollowUp, {
    ...expected,
    ontologyId: null,
    deferPendingGaps: false,
    guardOversized: false,
    maxAutoBlocks: 1200,
    maxAutoImages: 50,
  });
  for (const invalid of [
    null,
    [],
    { enabled: 1 },
    { ontologyId: {} },
    { concurrencyMode: 'parallel' },
    { deferPendingGaps: 'true' },
    { guardOversized: 'yes' },
    { maxAutoBlocks: 99 },
    { maxAutoBlocks: 20001 },
    { maxAutoBlocks: 800.5 },
    { maxAutoImages: 4 },
    { maxAutoImages: 501 },
    { maxAutoImages: '30' },
  ]) {
    await request(path, { version: changed.version, ontologyFollowUp: invalid }, { status: 400 });
  }
  await request(
    path,
    { version: defaults.version, ontologyFollowUp: { enabled: true } },
    { status: 409 }
  );
  assert.deepEqual(await request(path), changed);
});

test('目录、冻结清单和变更流返回精确的保存版本，以及最多 20 条当前待补摘要', async t => {
  const { request, store, registry, pipeline, update, events } = await fixture(t);
  const source = registry.register(document('Versioned')).source;
  const legacy = store.saveSource(source, capture({ source }).normalized);
  const current = await update({ id: source.id, requestId: 'capture-version' });
  pipeline.executors.local = ({ item }) => capture(item, { revision: 2, title: '纸灯展新版指引' });
  await pipeline.tick();
  const [{ snapshotId }] = pipeline.get(current.id).items;
  assert.notEqual(snapshotId, legacy.snapshotId);
  const firstGap = store.sync.register(source.id, gap('first'));
  store.db
    .prepare('UPDATE source_pending_items SET detected_at=? WHERE id=?')
    .run('2026-01-01T00:00:00.000Z', firstGap.id);
  store.sync.recordFailure(firstGap.id, '等待线上补齐');
  for (let i = 0; i < 22; i++) store.sync.register(source.id, gap('open-' + i));
  const resolved = store.sync.register(source.id, gap('resolved'));
  store.sync.resolve(source.id, { ids: [resolved.id] });

  const { items: selection } = await request('/v1/library/selection', { limit: 10 });
  const selected = selection.find(item => item.snapshotId === snapshotId);
  const historical = selection.find(item => item.snapshotId === legacy.snapshotId);
  assert.equal(historical.versionLabel, 'V1');
  assert.equal(historical.versionBump, null);
  assert.equal(historical.versionReason, '');
  const { versionLabel, versionBump, versionReason, pendingCount, pendingItems } = selected;
  assert.equal(versionLabel, 'V2');
  assert.equal(versionBump, 'major');
  assert.match(versionReason, /标题/);
  assert.equal(pendingCount, 23);
  assert.equal(pendingItems.length, 20);
  assert.ok(pendingItems.every(item => item.id !== resolved.id));
  const pending = pendingItems.find(item => item.id === firstGap.id);
  assert.deepEqual(pending, {
    id: firstGap.id,
    itemType: firstGap.itemType,
    scopeKey: 'first',
    reason: '等待线上补齐',
    updatedAt: new Date(pending.updatedAt).toISOString(),
  });
  assert.ok(pending.updatedAt > '2026-01-01T00:00:00.000Z');
  const manifest = await request('/v1/consumer/manifest', {
    requestId: 'freeze-version',
    sourceIds: [source.id],
  });
  assert.deepEqual(await request('/v1/consumer/manifest?id=' + manifest.id), manifest);
  const changes = await events();
  for (const item of [
    (await request('/v1/library')).items[0],
    (await request('/v1/library?records=workspace&lite=1')).items[0],
    manifest.sources[0],
    manifest.versions[0],
    changes.find(item => item.kind === 'material.saved' && item.snapshotId === snapshotId),
  ]) {
    assert.equal(item.versionLabel, versionLabel);
    assert.equal(item.versionBump, versionBump);
    assert.equal(item.versionReason, versionReason);
    assert.equal(item.pendingCount, pendingCount);
    assert.deepEqual(item.pendingItems, pendingItems);
  }
});

test('批量更新运行中可取消和恢复步骤 2，最后状态决定是否交接已验收资料', async t => {
  const entered = Promise.withResolvers(),
    gate = Promise.withResolvers();
  const { registry, request, pipeline, update, step2, detail, events } = await fixture(t, {
    async local({ item, requestId }) {
      if (requestId === 'batch-followup') {
        entered.resolve();
        await gate.promise;
      }
      return capture(item);
    },
  });
  const ids = ['LanternA', 'LanternB', 'LanternC'].map(
    name => registry.register(document(name)).source.id
  );
  const batch = await update({
    sourceIds: ids.slice(0, 2),
    requestId: 'batch-followup',
    ontologyFollowUp: followUp,
  });
  assert.deepEqual(batch.step2, {
    ...followUp,
    status: 'pending',
    batchId: null,
    updatedAt: batch.step2.updatedAt,
  });
  assert.equal(new Date(batch.step2.updatedAt).toISOString(), batch.step2.updatedAt);
  const running = pipeline.tick();
  try {
    await entered.promise;
    const { session } = await request('/materials/api/session');
    const browserPath = '/materials/api/collection-task/step2';
    const cancelled = await request(browserPath, { id: batch.id, action: 'cancel' }, { session });
    assert.equal(cancelled.phase, 'running');
    assert.equal(cancelled.step2.status, 'cancelled');
    assert.equal(cancelled.step2.enabled, false);
    const restored = await step2(batch.id, 'restore');
    assert.equal(restored.step2.status, 'pending');
    assert.equal(restored.step2.enabled, true);
  } finally {
    gate.resolve();
    await running;
  }
  const complete = await detail(batch.id);
  assert.equal(complete.phase, 'completed');
  assert.equal(complete.step1CompletedAt, complete.completedAt);
  assert.equal(complete.step1Items.length, 2);
  assert.ok(complete.items.every(item => item.readback.status === 'passed'));
  await pipeline.tick();
  const [handoff, ...duplicates] = (await events()).filter(
    row => row.kind === 'sync.step1_completed'
  );
  assert.deepEqual(duplicates, []);
  assert.equal(handoff.syncRunId, batch.id);
  assert.equal(handoff.runKind, 'manual');
  assert.equal(handoff.title, batch.reason);
  assert.deepEqual(handoff.step2, complete.step2);
  assert.deepEqual(handoff.items, complete.step1Items);
  assert.ok(handoff.items.every(item => item.versionLabel === 'V1' && item.outcome === 'saved'));
  const synced = await step2(batch.id, 'sync_state', { status: 'running', batchId: 'early-sync' });
  assert.equal(synced.step2.batchId, 'early-sync');
  assert.equal(
    (await step2(batch.id, 'mark_triggered', { batchId: 'early-sync', ontologyId: 'lantern' }))
      .step2.ontologyId,
    'lantern'
  );

  const cancelled = await update({ id: ids[2], requestId: 'without-handoff', step2: followUp });
  await step2(cancelled.id, 'cancel');
  await pipeline.tick();
  const done = await detail(cancelled.id);
  assert.equal(done.step2.status, 'cancelled');
  assert.equal(done.step1Items.length, 1);
  assert.equal(done.items[0].readback.status, 'passed');
  assert.ok(
    !(await events()).some(row => row.kind === 'sync.step1_completed' && row.syncRunId === done.id)
  );
  await step2(done.id, 'restore', {}, { status: 409 });
  const batchId = 'workbench-batch';
  const launched = await step2(done.id, 'mark_triggered', {
    batchId,
    ontologyId: 'lantern',
    concurrencyMode: 'single',
  });
  assert.equal(launched.step2.status, 'running');
  assert.equal(launched.step2.ontologyId, 'lantern');
  assert.equal(launched.step2.concurrencyMode, 'single');
  await step2(
    done.id,
    'sync_state',
    { status: 'stopped', batchId: 'other-batch' },
    { status: 409 }
  );
  assert.equal(
    (await step2(done.id, 'sync_state', { status: 'completed', batchId })).step2.status,
    'completed'
  );
  assert.equal((await step2(done.id, 'mark_triggered', { batchId })).step2.status, 'completed');
  assert.deepEqual((await detail(done.id)).step1Items, done.step1Items);
});

test('定时运行冻结生效设置，纯检查无交接事件，补齐核验后才交接', async t => {
  let currentRevision = 1;
  const { request, registry, pipeline, update, step2, detail, events } = await fixture(t, {
    revision: () => currentRevision,
    local: ({ item }) =>
      capture(item, { revision: currentRevision, text: '新版原文 ' + currentRevision }),
  });
  const source = registry.register(document('RepairAndDaily')).source;
  const settings = await request('/v1/sync-settings');
  const saved = await request('/v1/sync-settings', {
    version: settings.version,
    ontologyFollowUp: { ontologyId: 'daily', concurrencyMode: 'single' },
  });
  const [daily] = pipeline.schedule(monday);
  await request('/v1/sync-settings', {
    version: saved.version,
    ontologyFollowUp: { enabled: false },
  });
  await pipeline.tick();
  assert.deepEqual((await detail(daily.id)).step2, {
    ...saved.ontologyFollowUp,
    status: 'pending',
    batchId: null,
    updatedAt: daily.step2.updatedAt,
  });
  assert.ok(
    (await events()).some(row => row.kind === 'sync.step1_completed' && row.runKind === 'daily')
  );
  const noChange = await update({
    id: source.id,
    requestId: 'unchanged',
    ontologyFollowUp: followUp,
  });
  await pipeline.tick();
  assert.deepEqual((await detail(noChange.id)).step1Items, []);
  currentRevision = 2;

  const checkPath = '/v1/collection/full-check';
  const check = await request(
    checkPath,
    { requestId: 'check-only', autoRepair: false, ontologyFollowUp: followUp },
    { status: 202 }
  );
  assert.equal(check.step2.status, 'pending');
  await pipeline.tick();
  assert.deepEqual((await detail(check.id)).step1Items, []);
  const repair = await request(
    checkPath + '/repair',
    { runId: check.id, ontologyFollowUp: followUp },
    { status: 202 }
  );
  assert.equal(repair.task.step2.status, 'pending');
  await pipeline.tick();
  assert.equal((await detail(repair.task.id)).step1Items[0].outcome, 'repaired');
  const handoffs = (await events()).filter(row => row.kind === 'sync.step1_completed');
  assert.deepEqual(
    handoffs.map(row => [row.syncRunId, row.runKind]),
    [
      [daily.id, 'daily'],
      [repair.task.id, 'full_check'],
    ]
  );

  currentRevision = 3;
  const auto = await request(
    checkPath,
    { requestId: 'check-auto', ontologyFollowUp: followUp },
    { status: 202 }
  );
  await step2(auto.id, 'cancel');
  await pipeline.tick();
  const autoRepair = await detail((await detail(auto.id)).autoRepairRunId);
  assert.equal(autoRepair.checkRunId, auto.id);
  assert.equal(autoRepair.step2.status, 'cancelled');
  assert.equal(autoRepair.step1Items.length, 1);
  assert.ok(
    !(await events()).some(
      row => row.kind === 'sync.step1_completed' && row.syncRunId === autoRepair.id
    )
  );
  const manual = await update({ id: source.id, requestId: 'manual-default' });
  assert.equal(manual.step2.enabled, false);
  assert.equal(manual.step2.status, 'none');
});

test('验收失败保留旧原文，同版缺口重新核验通过后也能交接', async t => {
  let fail = false;
  const { store, registry, pipeline, update, detail, events } = await fixture(t, {
    local: ({ item }) => {
      if (fail) throw Error('测试采集暂时失败');
      return capture(item);
    },
  });
  const { id } = registry.register(document('SameVersion')).source;
  await update({ id, requestId: 'same-version-seed' });
  await pipeline.tick();
  const { snapshotId } = store.getSource(id);
  store.sync.register(id, {
    origin: 'update_failure',
    itemType: 'new_version',
    scopeKey: 'body',
    label: '重新核验来源原文',
    detail: { part: 'body', revision: 1 },
  });
  fail = true;
  const failed = await update({ id, requestId: 'same-version-failed', ontologyFollowUp: followUp });
  await pipeline.tick();
  assert.equal((await detail(failed.id)).phase, 'failed');
  assert.deepEqual((await detail(failed.id)).step1Items, []);
  assert.equal(store.getSource(id).snapshotId, snapshotId);
  assert.equal(
    store.readSnapshot(snapshotId, { fresh: true }).blocks[0].text,
    capture({ source: {} }).normalized.blocks[0].text
  );

  fail = false;
  const repaired = await update({
    id,
    requestId: 'same-version-repaired',
    ontologyFollowUp: followUp,
  });
  await pipeline.tick();
  const { items, step1Items } = await detail(repaired.id);
  assert.equal(items[0].state, 'unchanged');
  assert.equal(step1Items[0].snapshotId, snapshotId);
  assert.equal(step1Items[0].outcome, 'repaired');
  assert.equal(step1Items[0].pendingCount, 0);
  assert.deepEqual(
    (await events()).filter(row => row.kind === 'sync.step1_completed').map(row => row.syncRunId),
    [repaired.id]
  );
});
