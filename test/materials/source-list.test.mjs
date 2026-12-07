import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSourceSelection,
  sourceCollectionInput,
  sourceColumns,
  sourceFetchState,
  latestCoverageEnd,
  collectionItemOutcome,
} from '../../public/materials/source-list.mjs';

test('collection results summarize recurring attachment failures while retaining exact diagnostic details', () => {
  const warnings = [
    '消息附件保存失败：om_first',
    '消息附件保存失败：om_first（无法读取或写入附件文件）',
    '消息附件未读取：om_second',
  ];
  const outcome = collectionItemOutcome({
    coverage: { warnings, attachmentsCoverage: { complete: false } },
  });
  assert.equal(outcome.summary, '2 条消息的附件未完整保存');
  assert.deepEqual(outcome.details, warnings);
  assert.equal(
    collectionItemOutcome(
      { coverage: { unread: { iframe: 1 }, commentsRead: { complete: false } } },
      { iframe: '内嵌页面' }
    ).summary,
    '评论未完整获取，1 项内嵌页面未获取'
  );
  assert.equal(
    collectionItemOutcome({ error: '完整报文 {code:99991400}' }).summary,
    '飞书暂时限流，可稍后重试'
  );
  assert.equal(
    collectionItemOutcome({ coverage: { commentsRead: { complete: false, error: 'rate_limit' } } })
      .summary,
    '飞书限流，评论未完整获取'
  );
  assert.equal(
    collectionItemOutcome({
      source: { kind: 'meeting' },
      policy: { parts: ['transcript', 'summary'] },
      coverage: {
        parts: { transcript: 'unavailable', summary: 'unavailable' },
        warnings: ['飞书返回 2091005'],
      },
    }).summary,
    '逐字稿、会议总结未获取（飞书访问受限）'
  );
});
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startDataService } from '../../src/materials/store/data-service.mjs';
const source = (id, kind = 'document') => ({ id, title: '来源 ' + id, kind });
const storage = () => {
  const values = new Map();
  return { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
};

test('source selection survives pagination, filters, type switches and browser reloads without selecting unseen rows', () => {
  const saved = storage(),
    selection = createSourceSelection(saved);
  selection.set('document', [source('a'), source('b')], true);
  selection.observe('document', [source('c')]);
  assert.deepEqual(
    selection.items('document').map(v => v.id),
    ['a', 'b']
  );
  selection.set('document', [source('c')], true);
  selection.set('chat', [source('group', 'chat')], true);
  const restored = createSourceSelection(saved);
  assert.equal(restored.items('document').length, 3);
  assert.equal(restored.items('chat').length, 1);
  restored.set('document', [source('a'), source('c')], false);
  assert.deepEqual(
    restored.items('document').map(v => v.id),
    ['b']
  );
  restored.clear('document');
  assert.equal(restored.items('document').length, 0);
  assert.equal(restored.items('chat').length, 1);
});

test('batch request freezes only selected IDs and reuses its key through a retry; editing selection starts a new request', () => {
  const saved = storage(),
    selection = createSourceSelection(saved);
  selection.set('document', [source('b'), source('a')], true);
  const first = selection.request('document', () => 'request-one');
  assert.equal(
    createSourceSelection(saved).request('document', () => 'new-key'),
    first
  );
  assert.deepEqual(sourceCollectionInput(selection.items('document'), first), {
    requestId: 'request-one',
    sourceIds: ['a', 'b'],
    mode: 'incremental',
    reason: '来源管理批量更新',
  });
  selection.set('document', [source('a')], true);
  assert.equal(
    selection.request('document', () => 'unused'),
    first
  );
  selection.set('document', [source('c')], true);
  assert.equal(
    selection.request('document', () => 'request-two'),
    'request-two'
  );
  assert.throws(() => sourceCollectionInput([], first), /请选择/);
  assert.throws(() => sourceCollectionInput([source('manual', 'manual')], first), /在线来源/);
});

test('page selection limits are atomic and manual materials never participate in online collection', () => {
  const selection = createSourceSelection(storage());
  selection.set(
    'document',
    Array.from({ length: 80 }, (_, i) => source('a' + i)),
    true
  );
  assert.throws(
    () =>
      selection.set(
        'document',
        Array.from({ length: 30 }, (_, i) => source('b' + i)),
        true
      ),
    /最多更新 100/
  );
  assert.equal(selection.items('document').length, 80);
  assert.throws(() => selection.set('manual', [source('m', 'manual')], true), /不支持在线更新/);
  assert.deepEqual(selection.items('manual'), []);
  assert.throws(() => selection.set('document', [source('group', 'chat')], true), /类型不一致/);
});

test('source presentation distinguishes capture, version comparison and unknown completeness', () => {
  assert.equal(sourceColumns('document').find(v => v.key === 'date').label, '最近获取');
  assert.equal(sourceColumns('chat').find(v => v.key === 'state').label, '待获取内容');
  assert.equal(
    sourceColumns('manual').some(v => v.key === 'select'),
    false
  );
  assert.equal(sourceFetchState({ source: { kind: 'document' } }).label, '待首次获取');
  assert.equal(
    sourceFetchState({ source: { kind: 'document', snapshotId: 'v', coverage: {} } }).label,
    '完整度待核对'
  );
  assert.equal(
    sourceFetchState({
      source: {
        kind: 'document',
        snapshotId: 'v',
        lastReadError: '权限失败',
        coverage: { complete: true },
      },
    }).label,
    '最近获取失败'
  );
  assert.equal(
    sourceFetchState({
      source: {
        kind: 'meeting',
        snapshotId: 'v',
        coverage: { parts: { recording: 'unavailable' } },
      },
    }).label,
    '部分内容未获取'
  );
  assert.equal(
    sourceFetchState({ source: { kind: 'chat', snapshotId: 'v' }, gaps: [] }).label,
    '覆盖范围待核对'
  );
  assert.equal(
    sourceFetchState({ source: { kind: 'chat', snapshotId: 'v' }, gaps: [{ from: 'a', to: 'b' }] })
      .label,
    '1 段消息待获取'
  );
  assert.equal(sourceFetchState({ source: { kind: 'manual', snapshotId: 'v' } }).label, '已保存');
});

test('coverage position uses proven complete windows and never reports a future deadline as acquired', () => {
  const future = {
    from: '2026-11-01T00:00:00Z',
    to: '2026-12-01T00:00:00Z',
    at: '2026-11-12T00:00:00Z',
    complete: true,
  };
  assert.equal(latestCoverageEnd([future]), null);
  assert.equal(
    latestCoverageEnd([{ ...future, actualComplete: true, actualTo: '2026-11-11T00:00:00Z' }]),
    '2026-11-11T00:00:00Z'
  );
  assert.equal(
    latestCoverageEnd([{ ...future, actualComplete: true, actualTo: '2026-11-15T00:00:00Z' }]),
    null
  );
});

test('browser bulk update queues one scoped manual task, retries reuse it and unselected sources are untouched', async () => {
  const calls = [],
    service = await startDataService({
      root: mkdtempSync(join(tmpdir(), 'luli-source-batch-')),
      codeRoot: process.cwd(),
      automatic: false,
      collectionExecutors: {
        local: async ({ item }) => {
          calls.push(item.sourceId);
          return {
            identity: item.source.identity,
            normalized: {
              source: { id: item.sourceId, coverage: { complete: true } },
              blocks: [{ id: 'body', text: '隔离的已选来源原文' }],
              people: [],
              media: [],
            },
          };
        },
      },
    });
  try {
    const sources = ['one', 'two', 'unselected'].map(
      id =>
        service.registry.register({ url: 'https://example.larkoffice.com/docx/' + id, title: id })
          .source
    );
    const input = {
        sourceIds: sources
          .slice(0, 2)
          .map(source => source.id)
          .sort(),
        requestId: 'browser-bulk-once',
      },
      base = 'http://127.0.0.1:' + service.port;
    const { session } = await (await fetch(base + '/materials/api/session')).json();
    const post = () =>
      fetch(base + '/materials/api/source/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Luli-Data-Session': session },
        body: JSON.stringify(input),
      });
    const response = await post();
    assert.equal(response.status, 202);
    const task = await response.json();
    assert.equal(task.counts.document, 2);
    assert.equal((await (await post()).json()).id, task.id);
    assert.equal(service.pipeline.list().total, 1);
    await service.pipeline.tick();
    assert.equal(service.pipeline.get(task.id).phase, 'completed');
    assert.deepEqual(calls.sort(), input.sourceIds);
    assert.equal(service.store.getSource(sources[2].id).snapshotId, undefined);
  } finally {
    await service.close();
  }
});
