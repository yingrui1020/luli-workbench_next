import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { scheduleChatRepairs } from '../../src/materials/sync/chat-diagnostics.mjs';
import {
  chatRangePurpose,
  chatRunGroups,
  collectionSteps,
  currentReadbackStatus,
  runSummary,
} from '../../public/materials/material-sync-ui.mjs';

const range = { from: '2026-10-01T00:00:00.000Z', to: '2026-10-03T00:00:00.000Z' };
const normal = { from: range.from, to: '2026-10-02T00:00:00.000Z' };
const affected = { from: normal.to, to: range.to };
const at = '2026-10-02T02:12:30.437Z';
const message = (id, createdAt, text, extra = {}) => ({
  id,
  messageId: id,
  type: 'message',
  messageType: 'text',
  createdAt,
  updatedAt: String(Date.parse(createdAt)),
  edited: false,
  deleted: false,
  revisionSource: 'list',
  revisionReadAt: new Date().toISOString(),
  text,
  ...extra,
});

async function scenario(t, legacy) {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-chat-skip-')));
  const registry = new SourceRegistry(store);
  registry.setPolicy({ kind: 'chat', version: 1, patch: { parts: ['messages'], range } });
  const { source } = registry.register({ url: 'oc_chat_fixture', title: '演示群' });
  const calls = [];
  let failedRule;
  const executor = ({ item }) => {
    calls.push(item);
    let blocks,
      warnings = [],
      messageIssues = [],
      target = item.targetMessage;
    if (target) {
      blocks = [
        message(target.id, target.createdAt, '补核成功', {
          messageType: 'merge_forward',
          edited: true,
          revisionSource: 'message',
          revisionUncertain: Boolean(failedRule),
        }),
      ];
      if (failedRule) {
        blocks[0].text = '';
        blocks[0].revisionSource = 'unverified';
        warnings = ['单条消息已跳过：' + target.id];
        messageIssues = [
          {
            messageId: target.id,
            createdAt: target.createdAt,
            rule: failedRule,
            ...(failedRule === 'lookup_timeout'
              ? { cliExit: 4 }
              : { returned: 2, parents: 2, distinctParents: 2, linked: 0 }),
          },
        ];
      }
    } else if (item.range.from === normal.from) {
      blocks = [message('om_first', normal.from, '早期消息')];
    } else {
      blocks = [
        message('om_before', affected.from, '前一条'),
        message('om_skipped', at, '', { revisionUncertain: true, revisionSource: 'unverified' }),
        message('om_after', '2026-10-02T03:00:00.000Z', '后一条'),
      ];
      warnings = [(legacy ? '原始消息修订待核：' : '单条消息已跳过：') + 'om_skipped'];
      if (!legacy)
        messageIssues = [
          {
            messageId: 'om_skipped',
            createdAt: at,
            rule: 'conflicting_parent',
            returned: 2,
            parents: 2,
            distinctParents: 2,
            samples: [{ edited: true, body: '不应出现在诊断里的原文' }],
          },
        ];
    }
    return {
      identity: item.source.identity,
      normalized: {
        source: {
          coverage: {
            messages: blocks.length,
            paginationComplete: true,
            complete: !warnings.length,
            warnings,
            ...(messageIssues.length && { messageIssues }),
          },
        },
        original: { nativePageResults: [], ...(target && { singleMessageId: target.id }) },
        blocks,
      },
      ...(!target && {
        coverageWindow: { ...item.range, complete: true, evidence: '分页读取完毕' },
      }),
    };
  };
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: { local: executor },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  const input = {
    requestId: 'check-two-spans',
    sourceIds: [source.id],
    windows: { [source.id]: [normal, affected] },
  };
  const task = pipeline.create(input);
  await pipeline.tick();
  return {
    store,
    registry,
    pipeline,
    source,
    calls,
    taskId: task.id,
    setBad: (rule = 'conflicting_parent') => {
      failedRule = rule;
    },
  };
}

test('单条规则异常保存相邻消息，只在本段显示稳定的异常码，同一规则不会重试', async t => {
  const { store, pipeline, source, calls, taskId, registry } = await scenario(t, false);
  const view = pipeline.detail(taskId);
  assert.equal(view.phase, 'partial');
  assert.deepEqual(view.items[0].remainingPending, []);
  const partial = view.items[1];
  assert.equal(partial.machineOnly, true);
  assert.deepEqual([partial.savedMessages, partial.skippedMessages], [2, 1]);
  const code = partial.messageDiagnostics[0].code;
  assert.match(code, /^CHAT-102-/);
  const detail = pipeline.diagnostic(code);
  assert.equal(detail.messageId, 'om_skipped');
  assert.equal(detail.taskId, taskId);
  assert.equal(detail.evidence.parents, 2);
  assert.ok(!JSON.stringify(detail).includes('不应出现在诊断里的原文'));
  assert.deepEqual(
    pipeline.catalog.conversation(source).items.map(row => row.text),
    ['早期消息', '前一条', '内容待核', '后一条']
  );
  assert.equal(pipeline.control({ id: taskId, action: 'resume' }).phase, 'partial');
  scheduleChatRepairs(pipeline);
  const next = pipeline.create({
    requestId: 'same-rule-update',
    sourceIds: [source.id],
    mode: 'incremental',
  });
  await pipeline.tick();
  assert.equal(calls.length, 2);
  assert.equal(pipeline.detail(taskId).items[1].messageDiagnostics[0].code, code);
  assert.equal(store.sync.openItems(source.id).length, 1);
  assert.ok(!next.items.some(row => row.state === 'queued'));
  registry.setPolicy({
    kind: 'chat',
    version: registry.policy('chat').version,
    patch: { range: normal },
  });
  assert.throws(
    () => pipeline.diagnostic(code),
    error => error.status === 404
  );
});

test('旧版待核在规则升级后只读指定消息，打开核验后保留同一异常码和编辑状态', async t => {
  const { pipeline, store, source, calls, taskId } = await scenario(t, true);
  scheduleChatRepairs(pipeline);
  scheduleChatRepairs(pipeline);
  const code = pipeline.detail(taskId).items[1].messageDiagnostics[0].code;
  assert.equal(pipeline.diagnostic(code).status, 'open');
  await pipeline.tick();
  scheduleChatRepairs(pipeline);
  assert.equal(calls.length, 3);
  const target = calls.at(-1);
  assert.equal(target.targetMessage.id, 'om_skipped');
  assert.equal(Date.parse(target.range.to) - Date.parse(target.range.from), 1);
  const result = pipeline.diagnostic(code);
  assert.equal(result.status, 'resolved');
  assert.equal(result.resolution.edited, true);
  assert.equal(result.resolution.deleted, false);
  assert.ok(
    store
      .readSnapshot(result.resolution.snapshotId, { fresh: true })
      .blocks.some(row => row.text === '补核成功')
  );
  const recovered = pipeline.detail(taskId);
  assert.equal(recovered.items[1].automaticallyRepaired, true);
  assert.equal(recovered.items[1].readback.status, 'partial');
  assert.equal(currentReadbackStatus(recovered.items[1]), 'passed');
  assert.deepEqual([runSummary(recovered).completed, runSummary(recovered).attention], [1, 0]);
  assert.equal(collectionSteps(recovered)[0].status, 'completed');
  const mixed = { items: [...recovered.items, { sourceId: 'another', state: 'failed' }] };
  assert.deepEqual([runSummary(mixed).completed, runSummary(mixed).attention], [1, 1]);
  assert.ok(!pipeline.list({ attention: true }).items.some(row => row.id === taskId));
  assert.equal(store.sync.openItems(source.id).length, 0);
  assert.equal(
    pipeline.catalog.conversation(source).items.filter(row => row.messageId === 'om_skipped')
      .length,
    1
  );
  const next = pipeline.create({
    requestId: 'after-rule',
    sourceIds: [source.id],
    mode: 'incremental',
  });
  assert.ok(!next.items.some(row => row.state === 'queued'));
});

test('规则升级后依然冲突的消息保持跳过，重新调度不会重复采集', async t => {
  const { pipeline, store, source, calls, taskId, setBad } = await scenario(t, true);
  setBad();
  scheduleChatRepairs(pipeline);
  const code = pipeline.detail(taskId).items[1].messageDiagnostics[0].code;
  await pipeline.tick();
  scheduleChatRepairs(pipeline);
  await pipeline.tick();
  assert.equal(calls.length, 3);
  assert.equal(pipeline.diagnostic(code).status, 'open');
  assert.equal(store.sync.openItems(source.id).filter(row => row.detail.code).length, 1);
  assert.equal(
    pipeline.catalog.conversation(source).items.find(row => row.messageId === 'om_skipped')
      .revisionUncertain,
    true
  );
});

test('旧任务的历史复核和新消息分别统计，指定范围不会算作新增', () => {
  const item = { sourceId: 'oc_test', source: { title: '演示群' }, range, mode: 'incremental' };
  const items = [
    { ...item, knownMessages: [{ revision: null }] },
    item,
    { ...item, explicitWindow: true },
  ];
  assert.equal(chatRangePurpose(items[2]), 'selected');
  assert.deepEqual(
    chatRunGroups({ items }).map(g => [g.fresh, g.history]),
    [[1, 1]]
  );
});

test('北京时间午夜两侧的旧消息按两个自然日安排，时段端点仍然前含后不含', async t => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-chat-days-')));
  const registry = new SourceRegistry(store);
  registry.setPolicy({ kind: 'chat', version: 1, patch: { parts: ['messages'], range } });
  const { source } = registry.register({ url: 'oc_days' });
  const stamps = ['2026-10-01T15:59:50.000Z', '2026-10-01T16:00:03.000Z'];
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: {
      local: ({ item }) => ({
        identity: item.source.identity,
        normalized: {
          source: { coverage: { complete: true, messages: 2 } },
          blocks: stamps.map((at, i) => message('om_day' + i, at, '历史消息', { updatedAt: null })),
        },
        coverageWindow: { ...range, complete: true, evidence: '已读完本段' },
      }),
    },
  });
  t.after(async () => {
    await pipeline.close();
    store.close();
  });
  pipeline.create({ requestId: 'days-first', sourceIds: [source.id] });
  await pipeline.tick();
  const next = pipeline.create({
    requestId: 'days-next',
    sourceIds: [source.id],
    mode: 'incremental',
  });
  assert.deepEqual(
    next.items.map(item => [item.rangePurpose, item.range.from, item.range.to]),
    [
      ['history', stamps[0], '2026-10-01T16:00:00.000Z'],
      ['history', stamps[1], '2026-10-01T16:01:03.000Z'],
    ]
  );
});

test('单条飞书读取超时沿用原异常码，保留初次原因和最近一次的返回信息', async t => {
  const { pipeline, calls, taskId, setBad } = await scenario(t, true);
  setBad('lookup_timeout');
  scheduleChatRepairs(pipeline);
  const code = pipeline.detail(taskId).items[1].messageDiagnostics[0].code;
  await pipeline.tick();
  const record = pipeline.diagnostic(code);
  assert.equal(record.status, 'open');
  assert.equal(record.initial.rule, 'legacy_revision');
  assert.equal(record.rule, 'lookup_timeout');
  assert.deepEqual(record.evidence, { cliExit: 4 });
  assert.match(record.reason, /连接超时/);
  scheduleChatRepairs(pipeline);
  await pipeline.tick();
  assert.equal(calls.length, 3);
});
