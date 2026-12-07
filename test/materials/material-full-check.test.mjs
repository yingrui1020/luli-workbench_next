import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { DataClient, startDataService } from '../../src/materials/store/data-service.mjs';
import { SourceService } from '../../src/materials/store/source-service.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { AppError, sha } from '../../src/shared/storage-utils.mjs';

const DAY = 86400_000;
const monday = Date.parse('2026-11-23T00:00:00Z');
const iso = date => new Date(date).toISOString();
const document = title => ({ title, url: 'https://example.larkoffice.com/docx/' + title });
const meeting = title => ({ title, url: 'https://example.larkoffice.com/minutes/' + title });
const observation = (source, revision = 7) => ({
  identity: source.identity,
  revision,
  modifiedAt: iso(monday - DAY),
});

function capture(item, state = {}) {
  const { source, policy, range } = item;
  const files = [];
  const normalized = { source: { title: source.title, coverage: { complete: true } }, blocks: [] };
  const addFile = (rows, id, extension, fields) => {
    const bytes = Buffer.from('对象内容 ' + id);
    const name = sha(bytes) + '.' + extension;
    files.push({ name, base64: bytes.toString('base64') });
    rows.push({ id, asset: name, ...fields });
  };
  let coverageWindow;
  if (source.kind === 'document') {
    normalized.source.revision = state.revision ?? 7;
    normalized.blocks.push({ id: 'p', type: 'p', text: state.text || '入口设在左侧' });
    normalized.comments = state.comments || [];
    normalized.attachments = [];
    for (const id of state.attachments || [])
      addFile(normalized.attachments, id, 'bin', { type: 'file', token: id });
  } else if (source.kind === 'chat') {
    normalized.attachments = [];
    for (const row of state.messages || []) {
      if (row.createdAt < range.from || row.createdAt >= range.to) continue;
      normalized.blocks.push({
        id: row.id,
        messageId: row.id,
        type: 'message',
        text: '活动入口',
        createdAt: row.createdAt,
      });
      if (row.hasAttachment && !state.omitFiles)
        addFile(normalized.attachments, row.id + '-file', 'bin', {
          messageId: row.id,
          type: 'file',
        });
    }
    coverageWindow = { ...range, complete: true, evidence: '测试平台分页已完成' };
  } else {
    if (policy.parts.includes('transcript') && !state.omitTranscript)
      normalized.blocks.push({ id: 'turn', type: 'transcript', text: '活动入口', startMs: 0 });
    if (policy.parts.includes('summary') && !state.omitSummary)
      normalized.derived = { summary: '确认入口' };
    if (policy.parts.includes('roster'))
      normalized.source.participantDirectory = {
        members: (state.roster || ['joiner']).map(id => ({ id, name: id })),
      };
    if (policy.parts.includes('recording')) {
      normalized.media = [];
      addFile(normalized.media, 'recording', 'mp3', { type: 'recording' });
    }
  }
  return { identity: source.identity, normalized, coverageWindow, assets: files };
}

function fixture(t, { probe, state = {}, executors } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'luli-full-check-'));
  const store = new DataStore(root),
    registry = new SourceRegistry(store);
  const calls = [],
    probes = [];
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    checkProbe: input => {
      probes.push(input);
      return probe ? probe(input) : observation(input.source);
    },
    executors: {
      local: ({ item }) => {
        calls.push(item);
        return capture(item, state[item.source.title] || {});
      },
      ...executors,
    },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  const check = async (id, autoRepair = false, asOf = monday) => {
    const task = pipeline.fullCheck({ requestId: id, autoRepair }, { asOf });
    await pipeline.tick();
    return pipeline.detail(task.id);
  };
  const update = async (...sources) => {
    const task = pipeline.update({
      sourceIds: sources.map(source => source.id),
      requestId: 'seed-' + pipeline.all().length,
    });
    await pipeline.tick();
    return pipeline.detail(task.id);
  };
  const items = task => Object.fromEntries(task.items.map(item => [item.source.title, item]));
  return { root, store, registry, pipeline, calls, probes, check, update, items };
}

test('检查覆盖自动、仅手动和人工来源，调度始终只创建日常更新', async t => {
  const { store, registry, pipeline, calls, probes, check, items } = fixture(t);
  const auto = registry.register(document('Auto')).source;
  const manual = registry.register({
    ...document('OnlyManual'),
    updatePlan: { enabled: false },
  }).source;
  const sources = new SourceService(store, { materialCatalog: pipeline.catalog });
  t.after(() => sources.close());
  registry.registerManual(
    { requestId: 'local-text', title: '纸灯展记录', text: '手工保存的原件' },
    sources
  );
  const [daily] = pipeline.schedule(monday);
  assert.equal(daily.runType, 'daily');
  assert.deepEqual(
    daily.items.map(item => item.sourceId),
    [auto.id]
  );
  await pipeline.tick();
  assert.equal(pipeline.list({ runType: 'full_check' }).total, 0);
  const run = await check('all-sources');
  assert.equal(run.phase, 'completed');
  assert.deepEqual(run.counts, { document: 2, chat: 0, meeting: 0, manual: 1 });
  assert.equal(items(run).Auto.outcome, 'consistent');
  assert.equal(items(run).OnlyManual.outcome, 'missing_found');
  assert.equal(items(run)['纸灯展记录'].outcome, 'local_only');
  assert.equal(items(run)['纸灯展记录'].readback.status, 'passed');
  assert.deepEqual(new Set(probes.map(row => row.source.id)), new Set([auto.id, manual.id]));
  assert.equal(calls.length, 1);
  assert.equal(run.autoRepairStatus, 'disabled');
  assert.equal(pipeline.list({ runType: 'full_check' }).total, 1);
  assert.throws(() => pipeline.detail(run.id, { runType: 'manual' }), /不存在/);
});

test('同版文档标准与深度结果不同，策略冻结且检查不改原文或进度', async t => {
  const { store, registry, pipeline, check, update, items, probes } = fixture(t, {
    probe: ({ source, strategy }) => ({
      ...observation(source),
      ...(strategy.depth === 'deep' && {
        comments: { count: 2, replies: 1 },
        attachments: [
          { id: 'attachment-1', part: 'attachments' },
          { id: 'photo-1', part: 'images' },
        ],
      }),
    }),
  });
  const doc = registry.register(document('Deep')).source;
  await update(doc);
  const before = store.getSource(doc.id);
  const progress = store.sync.progress(doc.id);
  const standard = await check('standard');
  assert.equal(items(standard).Deep.outcome, 'consistent');
  assert.equal(standard.checkStrategy.document.depth, 'standard');
  assert.match(standard.strategyNote, /30 秒/);
  assert.throws(
    () => registry.setSyncSettings({ version: 1, checkStrategy: { chat: { segmentDays: 31 } } }),
    /1–30/
  );
  assert.throws(
    () => registry.setSyncSettings({ version: 1, checkStrategy: { manual: { mode: 'remote' } } }),
    /仅本地/
  );
  const saved = registry.setSyncSettings({
    version: 1,
    schedule: { global: { time: '09:00' } },
    checkStrategy: { document: { depth: 'deep', timeoutSec: 20 }, chat: { segmentDays: 14 } },
  });
  assert.equal(saved.schedule.global.time, '09:00');
  assert.equal(saved.checkStrategy.manual.mode, 'local_only');
  const queued = pipeline.fullCheck({ requestId: 'deep', autoRepair: false });
  registry.setSyncSettings({ version: 2, checkStrategy: { document: { depth: 'standard' } } });
  await pipeline.tick();
  const deep = pipeline.detail(queued.id);
  assert.equal(probes.at(-1).strategy.depth, 'deep');
  assert.deepEqual(deep.checkStrategy.document, { depth: 'deep', timeoutSec: 20 });
  assert.match(deep.strategyNote, /评论与图片附件清单/);
  const result = items(deep).Deep;
  assert.equal(result.outcome, 'missing_found');
  assert.equal(result.readback.status, 'passed');
  assert.deepEqual(result.remainingPending.map(row => row.detail.part).sort(), [
    'attachments',
    'comments',
    'images',
  ]);
  assert.ok(result.remainingPending.every(row => row.origin === 'full_check_missing'));
  assert.equal(
    result.remainingPending.find(row => row.detail.part === 'comments').detail.expectedCount,
    2
  );
  assert.deepEqual(store.getSource(doc.id), before);
  assert.deepEqual(store.sync.progress(doc.id), progress);
  assert.equal(store.versions(doc.id).length, 1);
  assert.equal(pipeline.fullCheck({ requestId: 'deep', autoRepair: false }).id, queued.id);
  assert.throws(() => pipeline.fullCheck({ requestId: 'deep', autoRepair: true }), /不同/);
  const reader = new DataStore(store.root, { readOnly: true });
  try {
    assert.equal(reader.syncSettings().checkStrategy.chat.segmentDays, 14);
  } finally {
    reader.close();
  }
});

test('文档权限、删除、限流、编辑中和缺版本返回未能核实，单篇超时会取消探针', async t => {
  let timed, firstProbe;
  const started = new Promise(resolve => {
    firstProbe = resolve;
  });
  const errors = {
    Permission: new AppError('没有飞书读取权限', 403),
    Rate: new AppError('飞书限流', 429),
    Deleted: new AppError('文档已删除或移出', 404),
  };
  const { registry, pipeline, items, store } = fixture(t, {
    probe: ({ source, signal }) => {
      if (errors[source.title]) throw errors[source.title];
      if (source.title === 'Timeout') {
        timed = signal;
        firstProbe();
        return new Promise(() => {});
      }
      if (source.title === 'Editing') return { ...observation(source), editing: true };
      return observation(source, null);
    },
  });
  for (const title of ['Permission', 'Rate', 'Deleted', 'MissingRevision', 'Timeout', 'Editing'])
    registry.register(document(title));
  registry.setSyncSettings({ version: 1, checkStrategy: { document: { timeoutSec: 10 } } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const run = pipeline.fullCheck({ requestId: 'unknowns' });
  const done = pipeline.tick();
  await started;
  t.mock.timers.tick(10_000);
  await done;
  assert.equal(timed.aborted, true);
  const finished = pipeline.detail(run.id);
  for (const item of finished.items) {
    assert.equal(item.outcome, 'unverifiable', item.source.title);
    assert.equal(store.sync.openItems(item.sourceId).length, 0);
  }
  assert.match(items(finished).Timeout.reason, /超时/);
  assert.match(items(finished).Rate.reason, /限流/);
  assert.match(items(finished).Permission.reason, /权限/);
  assert.match(items(finished).Editing.reason, /变化/);
  assert.equal(finished.autoRepairStatus, 'no_pending');
});

test('人工原件或附件损坏提示本地异常并登记可读性缺口', async t => {
  const { store, registry, pipeline, check, items, probes } = fixture(t);
  const sources = new SourceService(store, { materialCatalog: pipeline.catalog });
  t.after(() => sources.close());
  const { source } = registry.registerManual(
    {
      requestId: 'manual-attachment',
      title: '手工附件',
      text: '线下活动安排',
      files: [
        { name: '记录.txt', mime: 'text/plain', data: Buffer.from('活动安排').toString('base64') },
      ],
    },
    sources
  );
  const snapshot = store.readSnapshot(source.snapshotId);
  const file = join(store.rawRoot, 'assets', snapshot.attachments[0].asset);
  chmodSync(file, 0o600);
  writeFileSync(file, '损坏内容');
  const result = await check('manual-damage', true);
  assert.equal(items(result)['手工附件'].outcome, 'local_only');
  assert.equal(items(result)['手工附件'].readback.status, 'failed');
  assert.match(items(result)['手工附件'].reason, /本地.*异常/);
  assert.equal(items(result)['手工附件'].remainingPending[0].itemType, 'readability');
  unlinkSync(join(store.rawRoot, source.snapshotId + '.json'));
  const missing = await check('manual-missing');
  assert.match(items(missing)['手工附件'].readback.issues[0].reason, /原件缺失/);
  assert.equal(probes.length, 0);
  assert.equal(result.autoRepairStatus, 'no_pending');
});

test('群聊按 3、7、14 天拆分，同一来源的时段连续且截止不含', async t => {
  const { registry, pipeline, check, probes, items } = fixture(t, {
    probe: ({ source }) => ({ identity: source.identity, complete: true, messages: [] }),
  });
  const range = { from: iso(monday - 17 * DAY), to: iso(monday) };
  registry.register({ title: 'Chat', url: 'oc_segments', overrides: { range } });
  for (const [version, days, expected] of [
    [1, 3, 6],
    [2, 7, 3],
    [3, 14, 2],
  ]) {
    registry.setSyncSettings({ version, checkStrategy: { chat: { segmentDays: days } } });
    const before = probes.length;
    const checked = items(await check('chat-' + days)).Chat;
    assert.equal(checked.segments.length, expected);
    assert.equal(probes.length - before, expected);
    assert.equal(checked.segments[0].range.from, range.from);
    assert.equal(checked.segments.at(-1).range.to, range.to);
    for (let n = 1; n < expected; n++) {
      assert.equal(checked.segments[n].range.from, checked.segments[n - 1].range.to);
      assert.equal(
        Date.parse(checked.segments[n].range.from) - Date.parse(checked.segments[n - 1].range.from),
        days * DAY
      );
    }
  }
  assert.equal(pipeline.list({ runType: 'full_check' }).total, 3);
});

test('群聊核对编号、时间、附件及历史覆盖，持续限流只影响对应分段', async t => {
  const from = iso(monday - 10 * DAY),
    boundary = iso(monday - 3 * DAY),
    to = iso(monday);
  const present = { id: 'present', createdAt: iso(monday - 8 * DAY), hasAttachment: true };
  const missed = { id: 'missed', createdAt: iso(monday - 9 * DAY) };
  const state = { Group: { messages: [present] } };
  const { registry, pipeline, store, check, items, probes, calls } = fixture(t, {
    state,
    probe: ({ source, range }) => {
      if (source.kind !== 'chat') return observation(source);
      if (range.from === boundary) throw new AppError('飞书单段限流', 429);
      return { identity: source.identity, complete: true, messages: [present, missed] };
    },
  });
  const group = registry.register({
    title: 'Group',
    url: 'oc_fullcheck',
    overrides: { range: { from, to } },
  }).source;
  const doc = registry.register(document('Other')).source;
  pipeline.create({
    requestId: 'group-baseline',
    sourceIds: [group.id, doc.id],
    windows: { [group.id]: [{ from, to: boundary }] },
  });
  await pipeline.tick();
  const snapshot = store.readSnapshot(store.getSource(group.id).snapshotId);
  unlinkSync(join(store.rawRoot, 'assets', snapshot.attachments[0].asset));
  const run = await check('chat-finding');
  const { Group, Other } = items(run);
  assert.equal(Other.outcome, 'consistent');
  assert.equal(Group.outcome, 'missing_found');
  assert.equal(Group.unverifiedSegments, 1);
  assert.deepEqual(
    Group.segments.map(row => row.outcome),
    ['missing_found', 'unverifiable']
  );
  assert.equal(probes.filter(row => row.range?.from === boundary).length, 2);
  assert.equal(Group.remainingPending.length, 2);
  assert.ok(Group.remainingPending.every(row => row.detail.to <= boundary));
  assert.equal(
    Group.remainingPending.find(row => row.detail.part === 'messages').detail.expectedMessages[0]
      .id,
    'missed'
  );
  assert.equal(
    Group.remainingPending.find(row => row.detail.part === 'attachments').detail.messageId,
    'present'
  );
  state.Group.messages = [present, missed];
  const repaired = pipeline.repairCheck({ runId: run.id });
  await pipeline.tick();
  assert.equal(pipeline.detail(repaired.task.id).phase, 'completed');
  assert.equal(items(pipeline.detail(run.id)).Group.remainingPending.length, 0);
  assert.equal(calls.filter(item => item.source.id === group.id).length, 3);
  assert.ok(
    calls.filter(item => item.source.id === group.id).every(item => item.range.to <= boundary)
  );
});

test('跨分段话题回复沿用已查编号，一键补齐只请求漏存回复的时段', async t => {
  const from = iso(monday - 4 * DAY),
    boundary = iso(monday - DAY),
    to = iso(monday);
  const root = { id: 'root', createdAt: from };
  const reply = { id: 'reply', createdAt: iso(monday - DAY / 2), threadId: 'omt_fixture' };
  const state = { ThreadChat: { messages: [root] } };
  const { registry, check, calls, update, items, pipeline, probes } = fixture(t, {
    state,
    probe: ({ source, range }) => ({
      identity: source.identity,
      complete: true,
      ...(range.from === from
        ? { messages: [root], laterReplies: [reply], checkedThreads: [reply.threadId] }
        : { messages: [] }),
    }),
  });
  const source = registry.register({
    title: 'ThreadChat',
    url: 'oc_thread',
    overrides: { range: { from, to } },
  }).source;
  await update(source);
  registry.setSyncSettings({ version: 1, checkStrategy: { chat: { segmentDays: 3 } } });
  const run = await check('check-thread');
  assert.deepEqual(probes[1].checkedThreads, [reply.threadId]);
  assert.equal(probes[1].range.from, boundary);
  assert.deepEqual(
    items(run).ThreadChat.segments.map(row => row.outcome),
    ['consistent', 'missing_found']
  );
  state.ThreadChat.messages.push(reply);
  const { task } = pipeline.repairCheck({ runId: run.id });
  await pipeline.tick();
  assert.equal(pipeline.detail(task.id).phase, 'completed');
  assert.deepEqual(calls.at(-1).repairThreadIds, [reply.threadId]);
  assert.deepEqual(calls.at(-1).range, {
    from: reply.createdAt,
    to: iso(Date.parse(reply.createdAt) + 1000),
  });
  assert.equal(items(pipeline.detail(run.id)).ThreadChat.remainingPending.length, 0);
});

test('会议只核对策略内可用产物，参会名单开关与无录制凭据独立生效', async t => {
  const state = { Meeting: { roster: ['old'] } };
  const { registry, store, pipeline, update, check, items, probes } = fixture(t, {
    state,
    probe: ({ source, policy }) => {
      if (source.title === 'Denied') throw new AppError('无权查看妙记', 403);
      const artifacts = { transcript: true, summary: false };
      if (policy.parts.includes('roster')) artifacts.roster = true;
      return { identity: source.identity, artifacts, rosterIds: ['new'] };
    },
  });
  const source = registry.register({
    ...meeting('Meeting'),
    overrides: { parts: ['transcript', 'roster'] },
  }).source;
  registry.register({ ...meeting('Denied'), overrides: { parts: ['transcript'] } });
  registry.register({
    ...meeting('UnknownRecording'),
    overrides: { parts: ['transcript', 'recording'] },
  });
  await update(source);
  const run = await check('roster-enabled');
  assert.equal(items(run).Meeting.outcome, 'missing_found');
  assert.deepEqual(items(run).Meeting.remainingPending[0].detail.expectedRosterIds, ['new']);
  assert.equal(items(run).Denied.outcome, 'unverifiable');
  assert.match(items(run).Denied.reason, /无权/);
  assert.equal(items(run).UnknownRecording.outcome, 'unverifiable');
  assert.match(items(run).UnknownRecording.reason, /录音/);
  assert.equal(items(run).UnknownRecording.remainingPending.length, 0);
  assert.deepEqual(probes.find(input => input.source.id === source.id).policy.parts, [
    'transcript',
    'roster',
  ]);
  registry.setSyncSettings({ version: 1, checkStrategy: { meeting: { verifyRoster: false } } });
  const off = await check('roster-disabled');
  assert.equal(items(off).Meeting.outcome, 'consistent');
  assert.deepEqual(probes.filter(input => input.source.id === source.id).at(-1).policy.parts, [
    'transcript',
  ]);
  assert.equal(items(off).Meeting.remainingPending.length, 0);

  state.Meeting.roster = ['new'];
  const { task } = pipeline.repairCheck({ runId: run.id });
  await pipeline.tick();
  assert.equal(pipeline.detail(task.id).items[0].readback.status, 'passed');
  assert.equal(store.sync.openItems(source.id).length, 0);
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V1');
});

test('默认检查完自动开启一条手工补齐任务，含仅手动在线来源且通过打开验收', async t => {
  let revision = 7;
  const state = {};
  const { registry, pipeline, store, update, items, calls } = fixture(t, {
    state,
    probe: ({ source }) => observation(source, revision),
  });
  const a = registry.register(document('Auto')).source;
  const b = registry.register({ ...document('ManualOnly'), updatePlan: { enabled: false } }).source;
  await update(a, b);
  const before = store.sync.progress(b.id);
  revision = 8;
  state.Auto = state.ManualOnly = { revision, text: '照明与安全安排已经改到后门广场' };
  const run = pipeline.fullCheck({ requestId: 'default-repair' });
  assert.equal(run.autoRepair, true);
  await pipeline.tick();
  const result = pipeline.detail(run.id);
  assert.equal(result.phase, 'completed');
  assert.ok(result.autoRepairRunId);
  for (const item of result.items) {
    assert.equal(item.outcome, 'missing_found');
    assert.equal(item.readback.status, 'passed');
    assert.equal(item.remainingPending.length, 0);
  }
  assert.equal(items(result).ManualOnly.snapshotId, before.lastVerifiedSnapshotId);
  const repaired = pipeline.detail(result.autoRepairRunId, { runType: 'manual' });
  assert.equal(repaired.checkRunId, result.id);
  assert.equal(repaired.items.length, 2);
  assert.equal(repaired.phase, 'completed');
  assert.ok(repaired.items.every(item => item.readback.status === 'passed'));
  assert.equal(store.sync.progress(b.id).lastVerifiedRevision, 8);
  assert.equal(store.versions(a.id).length, 2);
  await pipeline.tick();
  assert.equal(calls.length, 4);
  assert.equal(pipeline.list({ runType: 'manual' }).total, 2);
});

test('关闭自动补齐时重复发现共用待补项，一键补齐只闭环打开后确实补全的内容', async t => {
  const state = {};
  const { registry, pipeline, store, update, check, items } = fixture(t, {
    state,
    probe: ({ source }) => ({
      ...observation(source),
      comments: { count: 1 },
      attachments: [],
    }),
  });
  const { source } = registry.register({ ...document('OneClick'), updatePlan: { enabled: false } });
  await update(source);
  registry.setSyncSettings({ version: 1, checkStrategy: { document: { depth: 'deep' } } });
  const first = await check('only-check');
  const second = await check('repeated-check');
  const pending = items(first).OneClick.remainingPending[0];
  assert.equal(items(second).OneClick.remainingPending[0].id, pending.id);
  assert.equal(store.sync.openItems(source.id).length, 1);
  assert.equal(pipeline.list({ runType: 'manual' }).total, 1);

  const { task: failed } = pipeline.repairCheck({ runId: second.id });
  await pipeline.tick();
  assert.equal(pipeline.detail(failed.id).items[0].state, 'partial');
  assert.equal(pipeline.detail(failed.id).items[0].readback.status, 'failed');
  assert.equal(store.versions(source.id).length, 1);
  assert.equal(items(pipeline.detail(first.id)).OneClick.remainingPending.length, 1);

  state.OneClick = { comments: [{ id: 'comment', content: '补充入口说明' }] };
  const { task } = pipeline.repairCheck({ runId: first.id, requestId: 'user-repair' });
  assert.equal(pipeline.repairCheck({ runId: first.id }).task.id, task.id);
  await pipeline.tick();
  assert.equal(store.sync.progress(source.id).lastVerifiedVersionLabel, 'V1.1');
  assert.equal(pipeline.detail(task.id).items[0].readback.status, 'passed');
  assert.equal(items(pipeline.detail(second.id)).OneClick.remainingPending.length, 0);
  assert.equal(
    pipeline.repairCheck({ runId: first.id, requestId: 'user-repair' }).status,
    'no_pending'
  );
  assert.equal(pipeline.repairCheck({ runId: second.id }).status, 'no_pending');
  assert.equal(pipeline.list({ runType: 'manual' }).total, 3);
});

test('资料服务接口读取和更新策略，发起检查与一键补齐并按类型读取明细', async t => {
  const root = mkdtempSync(join(tmpdir(), 'luli-full-check-api-'));
  const service = await startDataService({
    root,
    automatic: false,
    checkProbe: ({ source }) => observation(source),
    collectionExecutors: { local: ({ item }) => capture(item) },
  });
  t.after(() => service.close());
  const client = new DataClient({ root, url: 'http://127.0.0.1:' + service.port });
  const settings = await client.request('/v1/sync-settings');
  assert.equal(settings.schedule.global.time, '08:00');
  assert.equal(settings.checkStrategy.document.timeoutSec, 30);
  const next = await client.request('/v1/sync-settings', {
    version: settings.version,
    checkStrategy: { chat: { segmentDays: 3 } },
  });
  assert.equal(next.checkStrategy.chat.segmentDays, 3);
  service.registry.register(document('FromAPI'));
  const run = await client.request('/v1/collection/full-check', {
    requestId: 'api-check',
    autoRepair: false,
  });
  await service.pipeline.tick();
  const list = await client.request('/v1/collection-tasks?runType=full_check');
  assert.equal(list.items[0].id, run.id);
  assert.match(list.items[0].strategyNote, /每 3 天/);
  const detail = await client.request('/v1/collection-task?runType=full_check&id=' + run.id);
  assert.equal(detail.items[0].outcome, 'missing_found');
  assert.equal(detail.items[0].remainingPending.length, 1);
  assert.equal(
    (await client.request('/v1/collection/full-check/repair', { runId: run.id })).status,
    'queued'
  );
  await service.pipeline.tick();
  assert.equal(
    (await client.request('/v1/collection/full-check/repair', { runId: run.id })).status,
    'no_pending'
  );
});
