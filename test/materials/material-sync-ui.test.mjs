import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { defaultSyncSettings } from '../../src/materials/sync/schedule-policy.mjs';
import {
  attentionLabel,
  autoRepairOption,
  batchUpdateConfirmation,
  checkStrategyFields,
  currentPageSelection,
  fullCheckConfirmation,
  fullCheckInput,
  historicalVersion,
  historyVersions,
  keepLibrarySelection,
  repairableSources,
  resultLabel,
  scheduleFields,
  scheduleInput,
  scheduleLabel,
  syncSettingsInput,
  updateLabel,
  updateScheduleFields,
  updateSelection,
} from '../../public/materials/material-sync-ui.mjs';

const addForm = entries => {
  const form = new FormData();
  for (const [key, value] of Object.entries(entries))
    for (const part of Array.isArray(value) ? value : [value]) form.append(key, part);
  return form;
};

test('当前页勾选在同页刷新时保留，翻页、切换类型、搜索和筛选后清空', () => {
  const page = { view: 'library', kind: 'document', offset: 0, tag: 'all' };
  const selected = new Set(['a~1', 'b~1']);
  keepLibrarySelection(selected, page, { ...page });
  assert.equal(selected.size, 2);
  for (const patch of [
    { offset: 50 },
    { kind: 'chat' },
    { q: '入口' },
    { tag: 'updates' },
    { usage: 'pending' },
    { view: 'material' },
  ]) {
    selected.add('a~1');
    keepLibrarySelection(selected, page, { ...page, ...patch });
    assert.equal(selected.size, 0);
  }
});

test('批量更新确认只列当前页的在线来源，重复群聊窗口只发起一次更新', () => {
  const current = [
    { id: 'a', recordId: 'a~1', title: '纸灯<入口>', kind: 'chat' },
    { id: 'a', recordId: 'a~2', title: '纸灯<入口>', kind: 'chat' },
    { id: 'm', recordId: 'm~1', title: '人工记录', kind: 'manual' },
    { id: 'c', recordId: 'c~1', title: '未选文档', kind: 'document' },
  ];
  const selected = new Set(['a~1', 'a~2', 'm~1', 'elsewhere~1']);
  const update = updateSelection(currentPageSelection(current, selected));
  assert.deepEqual(update.sourceIds, ['a']);
  const confirmation = batchUpdateConfirmation(update.titles);
  assert.match(confirmation, /当前页选中的 1 个来源/);
  assert.match(confirmation, /纸灯&lt;入口&gt;/);
  assert.doesNotMatch(confirmation, /未选文档|人工记录|elsewhere/);
});

test('正常行只有更新动作，待补项和上次异常使用简短提示', () => {
  assert.equal(updateLabel({ pendingCount: 0 }), '更新');
  assert.equal(attentionLabel({ pendingCount: 0, syncState: 'current' }), '');
  assert.equal(attentionLabel({ pendingCount: 0, syncState: 'outdated' }), '');
  assert.equal(updateLabel({ pendingCount: 2, lastReadError: '故障' }), '补齐');
  assert.equal(attentionLabel({ pendingCount: 2, lastReadError: '故障' }), '待补 2 项');
  assert.equal(attentionLabel({ lastSyncIssue: '最近核对未能核实' }), '最近核对未能核实');
  assert.equal(resultLabel({ state: 'saved', readback: { status: 'passed' } }, {}), '更新成功');
});

test('资料详情使用真实主小版本、变化原因和引用数，历史原文可切回最新版本', () => {
  const versions = [
    { snapshotId: 'n', versionLabel: 'V2.1', versionReason: '补齐评论' },
    { snapshotId: 'p', versionLabel: 'V2', versionReason: '正文变化' },
  ];
  const rows = historyVersions(
    versions,
    new Map([
      ['n', 0],
      ['p', 2],
    ]),
    'p'
  );
  assert.deepEqual(
    rows.map(({ versionLabel, versionReason, referenceCount, reading }) => [
      versionLabel,
      versionReason,
      referenceCount,
      reading,
    ]),
    [
      ['V2.1', '补齐评论', 0, false],
      ['V2', '正文变化', 2, true],
    ]
  );
  assert.equal(historicalVersion({ kind: 'document', snapshotId: 'p' }, versions).snapshotId, 'n');
  assert.equal(historicalVersion({ kind: 'chat', snapshotId: 'p' }, versions), null);
  assert.equal(historicalVersion({ kind: 'meeting', snapshotId: 'n' }, versions), null);
});

test('单来源计划回显继承、仅手动和周计划，校验自定义星期与北京时间', () => {
  const base = defaultSyncSettings().schedule.global;
  assert.match(
    scheduleFields('source', base, { name: '来源', inherits: true }),
    /value="inherit" selected/
  );
  assert.deepEqual(scheduleInput(addForm({ 'source-frequency': 'inherit' }), 'source'), {
    inherit: true,
  });
  assert.deepEqual(scheduleInput(addForm({ 'source-frequency': 'manual' }), 'source'), {
    enabled: false,
    days: [],
  });
  const weekly = scheduleInput(
    addForm({
      'source-frequency': 'weekly',
      'source-weekday': 4,
      'source-time': '22:10',
    }),
    'source'
  );
  assert.deepEqual(weekly, { enabled: true, days: [4], time: '22:10' });
  assert.equal(scheduleLabel(weekly), '星期四 · 北京时间 22:10');
  assert.throws(
    () =>
      scheduleInput(addForm({ 'source-frequency': 'custom', 'source-time': '09:10' }), 'source'),
    /执行星期/
  );
  const controls = ['weekly', 'custom', 'time'].map(syncField => ({ dataset: { syncField } }));
  const frequency = {
    name: 'source-frequency',
    value: 'custom',
    closest: () => ({ querySelectorAll: () => controls }),
  };
  updateScheduleFields(frequency);
  assert.deepEqual(
    controls.map(control => [control.hidden, control.disabled]),
    [
      [true, true],
      [false, false],
      [false, false],
    ]
  );
  frequency.value = 'inherit';
  updateScheduleFields(frequency);
  assert.ok(controls.every(control => control.hidden && control.disabled));
  assert.throws(
    () => scheduleInput(addForm({ 'source-frequency': 'daily', 'source-time': '24:00' }), 'source'),
    /北京时间/
  );
});

test('采集策略同时提交已编辑的计划和核对项，并保留其他来源的继承设置', () => {
  const values = addForm({
    'global-frequency': 'custom',
    'global-days': [2, 4],
    'global-time': '09:20',
    'document-frequency': 'inherit',
    'chat-frequency': 'manual',
    'meeting-frequency': 'inherit',
    'document-depth': 'deep',
    'document-timeout': 60,
    'chat-segment': 14,
  });
  assert.deepEqual(syncSettingsInput(values, defaultSyncSettings()), {
    version: 1,
    schedule: {
      global: { enabled: true, days: [2, 4], time: '09:20', catchUpMissedDay: false },
      types: { chat: { enabled: false, days: [] } },
    },
    checkStrategy: {
      document: { depth: 'deep', timeoutSec: 60 },
      chat: { segmentDays: 14 },
      meeting: { verifyRoster: false },
    },
  });
  const updated = {
    document: { depth: 'deep', timeoutSec: 45 },
    chat: { segmentDays: 14 },
    meeting: { verifyRoster: false },
  };
  assert.match(checkStrategyFields(updated), /value="45" selected/);
  assert.match(checkStrategyFields(updated), /value="14" selected/);
});

test('全量检查确认仅一个默认勾选的自动补齐选项，取消时明确提交 false', () => {
  const strategy = defaultSyncSettings().checkStrategy;
  const html = fullCheckConfirmation(strategy) + autoRepairOption;
  assert.equal((html.match(/type="checkbox"/g) || []).length, 1);
  assert.match(html, /name="autoRepair" type="checkbox" checked/);
  assert.match(html, /包含设为仅手动的来源/);
  assert.match(html, /全部已登记来源.*人工材料/);
  assert.match(html, /每 7 天分段/);
  assert.deepEqual(
    fullCheckInput(addForm({ autoRepair: 'on' }), 3, () => 'checked'),
    { requestId: 'checked', autoRepair: true, settingsVersion: 3 }
  );
  assert.deepEqual(
    fullCheckInput(addForm({}), 3, () => 'only-check'),
    { requestId: 'only-check', autoRepair: false, settingsVersion: 3 }
  );
});

test('运行记录按类型和需关注筛选，逐条补齐只更新对应来源，一键动作关闭剩余缺口', async t => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-sync-ui-')));
  const registry = new SourceRegistry(store);
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    checkProbe: ({ source }) => ({
      identity: source.identity,
      revision: 1,
      modifiedAt: '2026-11-23T00:00:00Z',
    }),
    executors: {
      local: ({ item }) => ({
        identity: item.source.identity,
        normalized: {
          source: { revision: 1, coverage: { complete: true } },
          blocks: [{ id: 'body', type: 'p', text: '纸灯展原文' }],
        },
      }),
    },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  const source = title =>
    registry.register({ title, url: 'https://example.larkoffice.com/docx/' + title }).source;
  const a = source('A'),
    b = source('B');
  assert.throws(
    () => pipeline.fullCheck({ requestId: 'outdated-strategy', settingsVersion: 3 }),
    /策略已变化/
  );
  const check = pipeline.fullCheck({ requestId: 'check', autoRepair: false, settingsVersion: 1 });
  await pipeline.tick();
  assert.equal(pipeline.list({ runType: 'all', attention: '1' }).total, 1);
  assert.equal(pipeline.list({ runType: 'full_check' }).items[0].id, check.id);
  assert.equal(pipeline.list({ runType: 'manual' }).total, 0);
  assert.deepEqual(repairableSources(pipeline.detail(check.id)), new Set([a.id, b.id]));
  const single = pipeline.repairCheck({ runId: check.id, sourceId: a.id, requestId: 'one' });
  assert.deepEqual(
    single.task.items.map(item => item.sourceId),
    [a.id]
  );
  await pipeline.tick();
  assert.deepEqual(repairableSources(pipeline.detail(check.id)), new Set([b.id]));
  const rest = pipeline.repairCheck({ runId: check.id, requestId: 'all' });
  assert.deepEqual(
    rest.task.items.map(item => item.sourceId),
    [b.id]
  );
  assert.equal(rest.task.checkRunId, check.id);
  await pipeline.tick();
  assert.equal(pipeline.detail(rest.task.id).items[0].readback.status, 'passed');
  assert.equal(repairableSources(pipeline.detail(check.id)).size, 0);
  assert.equal(pipeline.repairCheck({ runId: check.id }).status, 'no_pending');
  const [daily] = pipeline.schedule(Date.parse('2026-11-23T00:00:00Z'));
  assert.equal(pipeline.list({ runType: 'daily' }).items[0].id, daily.id);
  assert.equal(pipeline.list({ runType: 'manual' }).total, 2);
});
