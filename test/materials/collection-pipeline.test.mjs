import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
const window = { from: '2026-10-28T16:00:00.000Z', to: '2026-11-11T16:00:00.000Z' };
const setup = executors => {
  const data = new DataStore(mkdtempSync(join(tmpdir(), 'luli-collection-pipeline-'))),
    registry = new SourceRegistry(data),
    people = new PeopleStore(data);
  registry.setPolicy({ kind: 'chat', version: 1, patch: { range: window } });
  return {
    data,
    registry,
    people,
    pipeline: new CollectionPipeline(data, { registry, people, executors, automatic: false }),
  };
};
const doc = suffix => ({ url: 'https://example.larkoffice.com/docx/' + suffix, title: suffix });
function captured(item, text = '已获取原文') {
  return {
    identity: item.source.identity,
    normalized: {
      source: { id: item.sourceId, title: item.source.title, coverage: { complete: true } },
      blocks: [
        {
          id: 'one',
          text,
          ...(item.range
            ? { type: 'message', createdAt: '2026-11-01T00:00:00.000Z', messageId: 'message-one' }
            : item.source.kind === 'meeting'
              ? { type: 'transcript' }
              : {}),
        },
      ],
      media: [],
      people: [],
      ...(item.source.kind === 'meeting' ? { derived: { summary: '已获取会议总结' } } : {}),
    },
    ...(item.range
      ? {
          coverageWindow: {
            ...item.range,
            complete: true,
            evidence: '原生分页结束且时间范围已逐条核对',
          },
        }
      : {}),
  };
}

test('a remote wait does not block an independent local task and same-source tasks stay serialized', async () => {
  let release, localDone;
  const held = new Promise(resolve => {
      release = resolve;
    }),
    local = new Promise(resolve => {
      localDone = resolve;
    });
  let first = true,
    remoteCalls = 0;
  const { data, registry, pipeline } = setup({
    manual: async ({ item }) => {
      remoteCalls++;
      if (first) {
        first = false;
        await held;
      }
      return captured(item);
    },
    local: async ({ item }) => {
      localDone();
      return captured(item);
    },
  });
  try {
    const a = registry.register({ ...doc('ManualLane'), overrides: { executor: 'manual' } }).source,
      b = registry.register(doc('Local')).source;
    const remote = pipeline.create({ requestId: 'remote', sourceIds: [a.id] }),
      independent = pipeline.create({ requestId: 'local', sourceIds: [b.id] }),
      overlap = pipeline.create({ requestId: 'same-source', sourceIds: [a.id] });
    const running = pipeline.tick();
    await local;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pipeline.get(independent.id).phase, 'completed');
    assert.equal(pipeline.get(remote.id).phase, 'running');
    assert.equal(pipeline.get(overlap.id).phase, 'queued');
    assert.equal(remoteCalls, 1);
    release();
    await running;
    assert.equal(pipeline.get(overlap.id).phase, 'completed');
    assert.equal(remoteCalls, 2);
  } finally {
    release();
    await pipeline.close();
    data.close();
  }
});

test('service shutdown preserves recoverable work instead of treating it as a user cancellation', async () => {
  let started;
  const ready = new Promise(resolve => {
    started = resolve;
  });
  let abortReason;
  const { data, registry, pipeline } = setup({
    local: async ({ signal }) => {
      started();
      await new Promise(resolve =>
        signal.addEventListener(
          'abort',
          () => {
            abortReason = signal.reason;
            resolve();
          },
          { once: true }
        )
      );
      throw Error('service stopped');
    },
  });
  try {
    const source = registry.register(doc('One')).source,
      task = pipeline.create({ requestId: 'shutdown', sourceIds: [source.id] });
    const running = pipeline.tick();
    await ready;
    await pipeline.close();
    await running;
    assert.equal(pipeline.get(task.id).phase, 'interrupted');
    assert.equal(pipeline.get(task.id).items[0].state, 'interrupted');
    assert.equal(abortReason.preserveRemote, true);
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('one mixed batch creates one manual task; requests, retries and object counts are durable', async () => {
  let calls = 0;
  const state = setup({
    local: async ({ item }) => {
      calls++;
      return captured(item);
    },
  });
  const { data, pipeline } = state;
  try {
    const input = {
      requestId: 'import-once',
      items: [
        doc('One'),
        { url: 'oc_group' },
        { url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group' },
        { url: 'https://applink.larkoffice.com/client/vctab/open?meetingId=7706381902479904390' },
        doc('One'),
      ],
    };
    const result = pipeline.importBatch(input),
      repeated = pipeline.importBatch(input);
    assert.equal(result.task.id, repeated.task.id);
    assert.equal(data.sources().length, 3);
    assert.deepEqual(result.task.counts, { document: 1, chat: 1, meeting: 1, manual: 0 });
    assert.equal(result.task.createdBy, 'import');
    assert.equal(result.task.phase, 'queued');
    assert.equal(data.sources().filter(source => source.snapshotId).length, 0);
    await pipeline.tick();
    assert.equal(pipeline.get(result.task.id).phase, 'completed');
    assert.equal(calls, 3);
    await pipeline.tick();
    assert.equal(calls, 3);
    assert.throws(() => pipeline.importBatch({ ...input, items: [doc('Other')] }), /不同导入内容/);
    const chat = data.sources().find(source => source.kind === 'chat');
    assert.equal(state.registry.coverage(chat.id).length, 1);
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('a failed source does not rerun successful sources; same task keeps frozen policies', async () => {
  const counts = new Map();
  let fail = true;
  const { data, registry, pipeline } = setup({
    local: async ({ item }) => {
      counts.set(item.source.title, (counts.get(item.source.title) || 0) + 1);
      if (item.source.title === 'Bad' && fail) throw Error('暂时无法读取');
      return captured(item);
    },
  });
  try {
    const imported = pipeline.importBatch({
      requestId: 'partial',
      items: [doc('Good'), doc('Bad')],
    });
    await pipeline.tick();
    const first = pipeline.get(imported.task.id);
    assert.equal(first.phase, 'partial');
    registry.setPolicy({ kind: 'document', version: 1, patch: { review: 'confirm' } });
    fail = false;
    pipeline.control({ id: first.id, action: 'resume' });
    await pipeline.tick();
    assert.equal(pipeline.get(first.id).phase, 'completed');
    assert.equal(counts.get('Good'), 1);
    assert.equal(counts.get('Bad'), 2);
    assert.ok(pipeline.get(first.id).items.every(item => item.policy.review === 'automatic'));
    assert.ok(data.sources().every(source => data.versions(source.id).length === 1));
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('out-of-scope, mismatched and unproved results never become complete archives', async () => {
  let mode = 'outside';
  const { data, registry, pipeline } = setup({
    local: async ({ item }) => {
      const value = captured(item);
      if (mode === 'outside') value.normalized.blocks[0].createdAt = '2026-11-12T00:00:00Z';
      if (mode === 'wrong') value.identity = 'another-source';
      if (mode === 'unproved') delete value.coverageWindow;
      return value;
    },
  });
  try {
    const result = pipeline.importBatch({
      requestId: 'bounds',
      items: [{ url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group' }],
    });
    await pipeline.tick();
    assert.equal(pipeline.get(result.task.id).phase, 'failed');
    assert.equal(data.versions(result.sourceIds[0]).length, 0);
    mode = 'wrong';
    pipeline.control({ id: result.task.id, action: 'resume' });
    await pipeline.tick();
    assert.equal(data.versions(result.sourceIds[0]).length, 0);
    mode = 'unproved';
    pipeline.control({ id: result.task.id, action: 'resume' });
    await pipeline.tick();
    assert.equal(pipeline.get(result.task.id).phase, 'partial');
    assert.equal(registry.coverage(result.sourceIds[0]).length, 0);
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('archive receipt recovers a crash between committing content and updating the task row', async () => {
  let calls = 0;
  const { data, registry, people, pipeline } = setup({
    local: async ({ item }) => {
      calls++;
      return captured(item);
    },
  });
  let next;
  try {
    const result = pipeline.importBatch({ requestId: 'crash', items: [doc('One')] });
    const task = pipeline.get(result.task.id);
    pipeline.save({
      ...task,
      phase: 'running',
      items: task.items.map(item => ({ ...item, state: 'running' })),
    });
    pipeline.archive(task.items[0], captured(task.items[0]), task.id);
    await pipeline.close();
    next = new CollectionPipeline(data, {
      registry,
      people,
      executors: {
        local: async () => {
          calls++;
          throw Error('不应重复获取');
        },
      },
      automatic: false,
    });
    assert.equal(next.get(task.id).phase, 'interrupted');
    next.control({ id: task.id, action: 'resume' });
    await next.tick();
    assert.equal(next.get(task.id).phase, 'completed');
    assert.equal(calls, 0);
    assert.equal(data.versions(task.items[0].sourceId).length, 1);
  } finally {
    await (next || pipeline).close();
    data.close();
  }
});

test('scope changes during execution retain received content for review', async () => {
  const state = setup({
    local: async ({ item }) => {
      state.registry.setSource({ id: item.sourceId, version: 1, overrides: { parts: ['body'] } });
      return captured(item);
    },
  });
  const { data, registry, pipeline } = state;
  try {
    const result = pipeline.importBatch({ requestId: 'changed-scope', items: [doc('One')] });
    await pipeline.tick();
    const source = data.getSource(result.sourceIds[0]);
    assert.equal(registry.state(source.id, source.snapshotId).effective, 'pending');
    assert.match(registry.state(source.id, source.snapshotId).reason, /范围已调整/);
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('a queued task respects current scope removal without materializing its removed entry', async () => {
  const { data, registry, pipeline } = setup({ local: async ({ item }) => captured(item) });
  try {
    const result = pipeline.importBatch({
      requestId: 'late-task',
      items: [doc('Old'), doc('Current')],
    });
    const current = data.sources().find(source => source.title === 'Current');
    registry.activateScope({ id: 'new-scope', sourceIds: [current.id] });
    await pipeline.tick();
    const old = data.sources().find(source => source.title === 'Old');
    assert.equal(data.versions(old.id).length, 0);
    const declined = pipeline.get(result.task.id).items.find(row => row.sourceId === old.id);
    assert.equal(declined.state, 'failed');
    assert.match(declined.error, /不在当前确认范围/);
    assert.throws(
      () => pipeline.create({ requestId: 'outside', sourceIds: [old.id] }),
      /不在当前确认范围/
    );
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('a future configured deadline is clipped to the task creation time', async () => {
  const { data, registry, pipeline } = setup({ local: async ({ item }) => captured(item) });
  try {
    registry.setPolicy({
      kind: 'chat',
      version: 2,
      patch: { range: { from: '2026-10-29T00:00:00Z', to: '2099-01-01T00:00:00Z' } },
    });
    const before = Date.now(),
      result = pipeline.importBatch({
        requestId: 'future-boundary',
        items: [{ url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group' }],
      });
    const to = Date.parse(result.task.items[0].range.to);
    assert.ok(to >= before && to <= Date.now());
    assert.notEqual(result.task.items[0].range.to, '2099-01-01T00:00:00.000Z');
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('incremental collection fills separate gaps for one source without losing receipts or counting it twice', async () => {
  const calls = [];
  const { data, registry, pipeline } = setup({
    local: async ({ item }) => {
      calls.push(item.range);
      return {
        identity: item.source.identity,
        normalized: { source: { id: item.sourceId, coverage: { complete: true } }, blocks: [] },
        coverageWindow: {
          ...item.range,
          complete: true,
          evidence: '已检查指定窗口，平台返回零条且分页结束',
        },
      };
    },
  });
  try {
    const { source } = registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group',
    });
    const middle = { from: '2026-11-02T00:00:00Z', to: '2026-11-05T00:00:00Z' };
    const first = pipeline.create({
      requestId: 'middle-only',
      sourceIds: [source.id],
      windows: { [source.id]: [middle] },
    });
    await pipeline.tick();
    assert.equal(pipeline.get(first.id).phase, 'completed');
    const gaps = pipeline.create({
      requestId: 'remaining-gaps',
      sourceIds: [source.id],
      mode: 'incremental',
    });
    assert.equal(gaps.items.length, 2);
    assert.equal(gaps.counts.chat, 1);
    assert.notEqual(gaps.items[0].itemId, gaps.items[1].itemId);
    assert.deepEqual(
      gaps.items.map(item => item.range),
      [
        { from: window.from, to: '2026-11-02T00:00:00.000Z' },
        { from: '2026-11-05T00:00:00.000Z', to: window.to },
      ]
    );
    await pipeline.tick();
    assert.equal(pipeline.get(gaps.id).phase, 'completed');
    assert.equal(calls.length, 3);
    assert.equal(
      data.db
        .prepare('SELECT COUNT(*) AS n FROM scoped_archive_receipts_v2 WHERE task_id=?')
        .get(gaps.id).n,
      2
    );
    assert.equal(registry.coverage(source.id).length, 3);
    const covered = pipeline.create({
      requestId: 'already-covered',
      sourceIds: [source.id],
      mode: 'incremental',
    });
    assert.equal(covered.phase, 'completed');
    assert.equal(covered.items[0].scopeAlreadyCovered, true);
    await pipeline.tick();
    assert.equal(calls.length, 3);
    assert.throws(
      () =>
        pipeline.create({
          requestId: 'expanded',
          sourceIds: [source.id],
          windows: { [source.id]: [{ from: '2026-01-01', to: '2026-11-12' }] },
        }),
      /不能扩大/
    );
  } finally {
    await pipeline.close();
    data.close();
  }
});

test('one local schedule slot creates one durable request and manual mode stops future scheduling', async () => {
  const { data, registry, pipeline } = setup({ local: async ({ item }) => captured(item) });
  try {
    const { source } = registry.register(doc('Scheduled'));
    registry.setSource({
      id: source.id,
      version: 1,
      overrides: { updateMode: 'scheduled', intervalMinutes: 5 },
    });
    const first = pipeline.schedule();
    assert.equal(first.length, 1);
    assert.equal(first[0].createdBy, 'schedule');
    assert.equal(pipeline.schedule().length, 0);
    await pipeline.tick();
    assert.equal(pipeline.get(first[0].id).phase, 'completed');
    assert.equal(pipeline.schedule().length, 0);
    registry.setSource({ id: source.id, version: 2, overrides: { updateMode: 'manual' } });
    assert.equal(pipeline.schedule(Date.now() + 600000).length, 0);
    assert.equal(data.versions(source.id).length, 1);
  } finally {
    await pipeline.close();
    data.close();
  }
});
