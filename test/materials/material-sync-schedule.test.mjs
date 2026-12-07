import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { DataClient, startDataService } from '../../src/materials/store/data-service.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';
import {
  beijingClock,
  defaultSyncSettings,
  dueSlot,
} from '../../src/materials/sync/schedule-policy.mjs';

const monday = Date.parse('2026-11-23T00:00:00Z');
const day = 24 * 60 * 60 * 1000;
const minute = 60 * 1000;
const stamp = value => new Date(value).toISOString();
const document = name => ({ url: 'https://example.larkoffice.com/docx/' + name, title: name });
const manualPlan = { enabled: false, days: [] };

function capture(item, { revision = 7, comments = [], parts = item.policy.parts } = {}) {
  const coverage = { complete: true };
  const normalized = { source: { title: item.source.title, coverage }, blocks: [] };
  const result = { identity: item.source.identity, normalized };
  if (item.source.kind === 'document') {
    normalized.source.revision = revision;
    normalized.blocks = [{ id: 'body', type: 'p', text: '纸灯展入口标牌位置和开放时间' }];
    normalized.comments = comments;
  } else if (item.source.kind === 'chat') {
    normalized.blocks = [
      {
        id: 'm-' + Date.parse(item.range.from),
        messageId: 'm-' + Date.parse(item.range.from),
        type: 'message',
        createdAt: item.range.from,
        text: '纸灯展消息',
      },
    ];
    result.coverageWindow = { ...item.range, complete: true, evidence: '平台已完成分页' };
  } else {
    if (parts.includes('transcript'))
      normalized.blocks = [{ id: 'speech', type: 'transcript', text: '入口设在左侧' }];
    if (parts.includes('summary')) normalized.derived = { summary: '确认入口位置' };
    if (parts.includes('recording')) {
      const bytes = Buffer.from('测试录音');
      const asset = sha(bytes) + '.mp3';
      normalized.media = [{ id: 'audio', type: 'recording', mime: 'audio/mpeg', asset }];
      result.assets = [{ name: asset, base64: bytes.toString('base64') }];
    }
    if (parts.includes('roster'))
      normalized.source.participantDirectory = {
        members: [{ id: 'person-1', name: '测试参会人' }],
      };
  }
  return result;
}

function fixture(t, { local = item => capture(item), checkOnline } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-sync-schedule-'));
  const store = new DataStore(root),
    registry = new SourceRegistry(store);
  const calls = [];
  const pipeline = new CollectionPipeline(store, {
    registry,
    checkOnline,
    automatic: false,
    executors: {
      local: ({ item }) => {
        calls.push(item);
        return local(item);
      },
    },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  return { root, store, registry, pipeline, calls };
}

test('北京时间工作日 08:00 触发，周末和未到触发时间没有运行记录', async t => {
  const { pipeline, registry } = fixture(t);
  const { global } = defaultSyncSettings();
  assert.deepEqual(beijingClock(monday), { date: '2026-11-23', weekday: 1, time: '08:00' });
  assert.equal(beijingClock(monday - day - 9 * 60 * minute).weekday, 6);
  assert.equal(dueSlot(global, monday - minute), null);
  assert.equal(dueSlot(global, monday + 5 * day), null);
  assert.equal(dueSlot(global, monday + 6 * day), null);
  assert.equal(
    dueSlot({ ...global, days: [0, 1, 2, 3, 4, 5, 6] }, monday + 6 * day).date,
    '2026-11-29'
  );
  assert.equal(dueSlot({ ...global, catchUpMissedDay: false }, monday + minute), null);

  assert.deepEqual(pipeline.schedule(monday), []);
  registry.register(document('Workday'));
  for (const time of [monday - 2 * day, monday - day, monday - minute])
    assert.deepEqual(pipeline.schedule(time), []);
  assert.equal(pipeline.list().total, 0);
  for (let i = 0; i < 5; i++) {
    const [task] = pipeline.schedule(monday + i * day);
    assert.equal(task.runType, 'daily');
    assert.equal(task.scheduledFor.time, '08:00');
    await pipeline.tick();
  }
  assert.deepEqual(pipeline.schedule(monday + 5 * day), []);
  assert.deepEqual(pipeline.schedule(monday + 6 * day), []);
  assert.equal(pipeline.list({ runType: 'daily' }).total, 5);
});

test('休眠恢复只补当天，命中同一时刻的文档和会议合并为一条且冻结计划', async t => {
  const { pipeline, registry, store } = fixture(t);
  const a = registry.register(document('A')).source;
  const b = registry.register(document('B')).source;
  const meeting = registry.register({
    url: 'https://example.larkoffice.com/minutes/Meeting',
  }).source;
  registry.register({ ...document('Disabled'), updatePlan: manualPlan });
  const thursday = monday + 3 * day + 3 * 60 * minute;
  const [task] = pipeline.schedule(thursday);
  assert.deepEqual(task.scheduledFor, { date: '2026-11-26', time: '08:00', catchUp: true });
  assert.match(task.strategyNote, /当天补跑/);
  assert.deepEqual(task.items.map(item => item.sourceId).sort(), [a.id, b.id, meeting.id].sort());
  assert.ok(task.items.every(item => item.updatePlan.time === '08:00'));
  registry.setSyncSettings({ version: 1, global: { time: '11:15' } });
  await pipeline.tick();
  assert.equal(pipeline.get(task.id).items[0].updatePlan.time, '08:00');
  assert.deepEqual(pipeline.schedule(thursday), []);
  assert.equal(pipeline.list().total, 1);

  const restarted = new CollectionPipeline(store, { registry, automatic: false });
  t.after(() => restarted.close());
  registry.setSyncSettings({ version: 2, global: { time: '08:00' } });
  assert.deepEqual(restarted.schedule(thursday + minute), []);
  const [tomorrow] = restarted.schedule(monday + 4 * day + minute);
  assert.equal(tomorrow.scheduledFor.date, '2026-11-27');
  assert.equal(restarted.list().total, 2);
});

test('计划持久化，支持全局、类型和单来源覆写以及旧分钟计划和仅手动设置', () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-schedule-migration-'));
  let store = new DataStore(root);
  try {
    store.db.exec('DROP TABLE sync_settings');
    store.close();
    const reader = new DataStore(root, { readOnly: true });
    try {
      assert.deepEqual(reader.syncSettings(), defaultSyncSettings());
    } finally {
      reader.close();
    }
    store = new DataStore(root);
    let registry = new SourceRegistry(store);
    const doc = registry.register(document('Normal')).source;
    const old = registry.register({
      ...document('Legacy'),
      overrides: { updateMode: 'scheduled', intervalMinutes: 15 },
    }).source;
    const oldManual = registry.register({
      ...document('LegacyManual'),
      overrides: { updateMode: 'manual' },
    }).source;
    const chat = registry.register({ url: 'oc_schedule' }).source;
    const manual = store.saveSource({ id: 'manual-1', title: '人工资料', kind: 'manual' });
    assert.equal(registry.effectiveSchedule(old.id).legacyIntervalMinutes, 15);
    assert.equal(registry.effectiveSchedule(oldManual.id).enabled, false);
    assert.equal(registry.effectiveSchedule(manual.id).enabled, false);
    assert.throws(
      () => registry.setSource({ id: manual.id, version: 0, updatePlan: { enabled: true } }),
      /固定/
    );
    assert.throws(
      () => registry.setSyncSettings({ version: 1, global: { timezone: 'UTC' } }),
      /北京时间/
    );
    assert.throws(
      () => registry.setSyncSettings({ version: 1, global: { time: '24:00' } }),
      /有效/
    );

    registry.setSyncSettings({
      version: 1,
      global: { days: [1], time: '22:00' },
      types: { chat: { days: [0, 1, 2, 3, 4, 5, 6], time: '09:30' } },
    });
    assert.deepEqual(registry.effectiveSchedule(doc.id).days, [1]);
    assert.equal(registry.effectiveSchedule(doc.id).time, '22:00');
    assert.deepEqual(registry.effectiveSchedule(chat.id).days, [0, 1, 2, 3, 4, 5, 6]);
    const version = store.saveSource(
      doc,
      capture({ source: doc, policy: { parts: ['body'] } }).normalized
    ).snapshotId;
    registry.setSource({ id: doc.id, version: 1, updatePlan: { days: [4, 2], time: '07:18' } });
    assert.deepEqual(registry.effectiveSchedule(doc.id).days, [2, 4]);
    assert.equal(dueSlot(registry.effectiveSchedule(doc.id), monday), null);
    assert.equal(dueSlot(registry.effectiveSchedule(doc.id), monday + day).time, '07:18');
    assert.equal(store.getSource(doc.id).snapshotId, version);

    registry.setSyncSettings({ version: 2, global: manualPlan });
    assert.equal(registry.effectiveSchedule(doc.id).enabled, true);
    assert.equal(registry.effectiveSchedule(old.id).legacyIntervalMinutes, 15);
    registry.setSource({ id: doc.id, version: 2, updatePlan: { inherit: true } });
    registry.setSource({ id: old.id, version: 1, updatePlan: { inherit: true } });
    store.close();
    store = new DataStore(root);
    registry = new SourceRegistry(store);
    assert.equal(registry.syncSettings().version, 3);
    assert.equal(registry.effectiveSchedule(doc.id).enabled, false);
    assert.equal(registry.effectiveSchedule(old.id).enabled, false);
    assert.equal(registry.effectiveSchedule(chat.id).time, '09:30');
    assert.equal(store.versions(doc.id).length, 1);
  } finally {
    store.close();
  }
});

test('线上修订未变且原文可读时跳过抓取，有待补时用同一进度补齐', async t => {
  let comments = [],
    checks = 0;
  const { pipeline, registry, store, calls } = fixture(t, {
    local: item => capture(item, { comments }),
    checkOnline: async source => {
      checks++;
      return { identity: source.identity, revision: 7, checkedAt: stamp(Date.now()) };
    },
  });
  const { source } = registry.register(document('Revisions'));
  const manual = pipeline.update({ requestId: 'manual-first', id: source.id });
  await pipeline.tick();
  const initial = store.sync.progress(source.id);
  assert.equal(pipeline.get(manual.id).runType, 'manual');
  assert.equal(initial.lastVerifiedRevision, 7);
  const [daily] = pipeline.schedule(monday);
  await pipeline.tick();
  const [unchanged] = pipeline.get(daily.id).items;
  assert.equal(unchanged.state, 'unchanged');
  assert.equal(unchanged.readback.status, 'passed');
  assert.equal(unchanged.onlineCheck.status, 'current');
  assert.equal(unchanged.snapshotId, initial.lastVerifiedSnapshotId);
  assert.equal(store.versions(source.id).length, 1);
  assert.equal(calls.length, 1);
  assert.equal(checks, 1);

  const pending = store.sync.register(source.id, {
    origin: 'full_check_missing',
    itemType: 'document_comments',
    scopeKey: 'comments',
    label: '漏存评论',
    detail: { revision: 7, expectedCount: 1 },
  });
  comments = [{ id: 'comment', content: '补充入口位置' }];
  const [repair] = pipeline.schedule(monday + day);
  await pipeline.tick();
  assert.equal(pipeline.get(repair.id).items[0].pendingCount, 0);
  assert.equal(calls.length, 2);
  assert.equal(
    store.sync.pendingItems(source.id).find(row => row.id === pending.id).resolvedRunId,
    repair.id
  );
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V1.1');
});

test('群聊只拉已验覆盖之后的消息及合并后的历史缺口', async t => {
  const { pipeline, registry, store, calls } = fixture(t);
  const from = stamp(monday - 5 * day),
    to = stamp(monday - day);
  const { source } = registry.register({ url: 'oc_history', overrides: { range: { from } } });
  pipeline.create({
    requestId: 'verified-window',
    sourceIds: [source.id],
    windows: { [source.id]: [{ from, to }] },
  });
  await pipeline.tick();
  for (const [i, gap] of [
    [0, { from: stamp(monday - 4 * day), to: stamp(monday - 3 * day) }],
    [1, { from: stamp(monday - 3.5 * day), to: stamp(monday - 2 * day) }],
  ])
    store.sync.register(source.id, {
      origin: 'full_check_missing',
      itemType: 'chat_gap',
      scopeKey: 'gap-' + i,
      label: '漏存群消息',
      detail: { range: gap },
    });
  const [task] = pipeline.schedule(monday);
  const expected = [
    { from: stamp(monday - 4 * day), to: stamp(monday - 2 * day) },
    { from: to, to: stamp(monday) },
  ];
  assert.deepEqual(
    task.items.map(item => item.range),
    expected
  );
  await pipeline.tick();
  assert.deepEqual(
    calls.slice(1).map(item => item.range),
    expected
  );
  assert.equal(pipeline.get(task.id).phase, 'completed');
  assert.equal(store.sync.openItems(source.id).length, 0);
  assert.deepEqual(store.sync.progress(source.id).coveredSpans, [{ from, to: stamp(monday) }]);
  assert.equal(pipeline.catalog.detail({ id: source.id }).source.versionLabel, null);
});

test('会议只获取待补产物，合并既有逐字稿后再实际打开验收', async t => {
  const { pipeline, registry, store, calls } = fixture(t);
  const { source } = registry.register({
    url: 'https://example.larkoffice.com/minutes/Repair',
    overrides: { parts: ['transcript'] },
  });
  pipeline.update({ id: source.id, requestId: 'transcript-first' });
  await pipeline.tick();
  registry.setSource({
    id: source.id,
    version: 1,
    overrides: { parts: ['transcript', 'summary'] },
  });
  const [daily] = pipeline.schedule(monday);
  await pipeline.tick();
  assert.deepEqual(
    calls.map(item => item.policy.parts),
    [['transcript'], ['summary']]
  );
  const [result] = pipeline.get(daily.id).items;
  assert.equal(result.readback.status, 'passed');
  const current = store.readSnapshot(result.snapshotId);
  assert.equal(current.blocks[0].type, 'transcript');
  assert.ok(current.derived.summary);
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V1.1');
  const task = pipeline.update({ id: source.id, requestId: 'meeting-complete' });
  await pipeline.tick();
  assert.equal(pipeline.get(task.id).items[0].state, 'unchanged');
  assert.equal(calls.length, 2);
  registry.setSource({
    id: source.id,
    version: 2,
    overrides: { parts: ['transcript', 'summary', 'recording', 'roster'] },
  });
  const pending = store.sync.register(source.id, {
    origin: 'full_check_missing',
    itemType: 'meeting_recording',
    scopeKey: 'recording',
    label: '待补录音',
  });
  const supplement = pipeline.update({ id: source.id, requestId: 'meeting-recording-roster' });
  await pipeline.tick();
  assert.deepEqual(calls[2].policy.parts, ['recording', 'roster']);
  const finished = pipeline.get(supplement.id).items[0];
  assert.equal(finished.readback.status, 'passed');
  assert.equal(
    store.sync.pendingItems(source.id).find(row => row.id === pending.id).resolvedRunId,
    supplement.id
  );
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V2');
  assert.equal(store.readSnapshot(finished.snapshotId).blocks[0].type, 'transcript');
});

test('群聊排队期间已由另一次手工更新覆盖的窗口不重复拉取', async t => {
  const { pipeline, registry, calls } = fixture(t);
  const from = stamp(monday - day),
    to = stamp(monday);
  const { source } = registry.register({ url: 'oc_queued', overrides: { range: { from, to } } });
  const first = pipeline.update({ id: source.id, requestId: 'chat-queued-one' });
  const second = pipeline.update({ id: source.id, requestId: 'chat-queued-two' });
  await pipeline.tick();
  assert.equal(calls.length, 1);
  assert.equal(
    pipeline.get(second.id).items[0].snapshotId,
    pipeline.get(first.id).items[0].snapshotId
  );
  assert.equal(pipeline.get(second.id).items[0].state, 'unchanged');
});

test('日常更新避让执行中的手工来源，手工可批量更新仅手动的选中项', async t => {
  let begin, release;
  const started = new Promise(resolve => {
    begin = resolve;
  });
  const hold = new Promise(resolve => {
    release = resolve;
  });
  t.after(() => release());
  const { pipeline, registry, store, calls } = fixture(t, {
    local: async item => {
      if (item.source.title === 'Running') {
        begin();
        await hold;
      }
      return capture(item);
    },
  });
  const a = registry.register(document('Running')).source;
  const b = registry.register(document('Other')).source;
  const c = registry.register({ ...document('OnlyManual'), updatePlan: manualPlan }).source;
  const d = registry.register({ ...document('Unselected'), updatePlan: manualPlan }).source;
  pipeline.update({ requestId: 'single', id: a.id });
  const work = pipeline.tick();
  try {
    await started;
    const [daily] = pipeline.schedule(monday);
    assert.deepEqual(
      daily.items.map(item => item.sourceId),
      [b.id]
    );
  } finally {
    release();
    await work;
  }

  const batch = pipeline.update({ requestId: 'selected', sourceIds: [a.id, c.id, c.id] });
  assert.equal(pipeline.update({ requestId: 'selected', sourceIds: [a.id, c.id] }).id, batch.id);
  await pipeline.tick();
  assert.deepEqual(
    pipeline
      .get(batch.id)
      .items.map(item => item.sourceId)
      .sort(),
    [a.id, c.id].sort()
  );
  assert.ok(store.sync.progress(c.id));
  assert.equal(store.sync.progress(d.id), null);
  assert.ok(calls.every(item => item.sourceId !== d.id));
});

test('资料服务提供配置、单来源计划及手工更新接口', async () => {
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-sync-schedule-http-')),
    automatic: false,
    collectionExecutors: { local: ({ item }) => capture(item) },
  });
  try {
    const client = new DataClient({
      url: 'http://127.0.0.1:' + service.port,
      root: service.store.root,
    });
    const current = await client.request('/v1/sync-settings');
    assert.equal(current.global.time, '08:00');
    await client.request('/v1/sync-settings', { version: current.version, global: manualPlan });
    const { source } = service.registry.register(document('HttpSource'));
    const route = '/v1/source/schedule';
    const initial = await client.request(route + '?id=' + source.id);
    assert.equal(initial.effectivePlan.enabled, false);
    const changed = await client.request(route, {
      id: source.id,
      version: initial.version,
      updatePlan: { days: [1], time: '06:30' },
    });
    assert.equal(changed.effectivePlan.time, '06:30');
    const task = await client.request('/v1/source/update', {
      requestId: 'http-update',
      id: source.id,
    });
    await service.pipeline.tick();
    assert.equal((await client.request('/v1/collection-task?id=' + task.id)).phase, 'completed');
    assert.equal((await client.request('/v1/collection-tasks?runType=manual')).total, 1);
  } finally {
    await service.close();
  }
});
