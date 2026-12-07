import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import { BrowserCaptures } from '../../src/materials/sync/browser-capture.mjs';

test('visible browser content supplements only a matching registered component, retaining the previous original and its lineage', async () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-browser-capture-'))),
    registry = new SourceRegistry(store);
  let captures;
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: { manual: ({ item }) => captures.collect(item) },
  });
  try {
    const { source } = registry.register({ url: 'https://example.larkoffice.com/docx/Document' }),
      first = store.saveSource(source, {
        source: {
          id: source.id,
          revision: 7,
          coverage: {
            complete: false,
            unread: { synced_reference: 1 },
            warnings: ['同步引用读取失败：无权限'],
          },
        },
        blocks: [
          { id: 'before', text: '前文' },
          { id: 'after', text: '后文' },
        ],
        components: [
          {
            id: 'missing',
            type: 'synced_reference',
            'src-token': 'Original',
            'src-block-id': 'block',
          },
        ],
        layout: { blockOrder: ['before', 'missing', 'after'] },
        original: { xml: '不可覆盖的原始记录' },
      });
    let online = 7;
    captures = new BrowserCaptures(store, {
      registry,
      pipeline,
      verifyOnline: async source => ({
        identity: source.identity,
        revision: online,
        checkedAt: new Date().toISOString(),
      }),
    });
    const input = {
      requestId: 'visible-table',
      sourceId: source.id,
      snapshotId: first.snapshotId,
      captures: [
        {
          componentId: 'missing',
          url: source.url,
          capturedAt: new Date().toISOString(),
          complete: true,
          blocks: [
            {
              type: 'row',
              table: 'visible',
              text: '页面原始数据',
              cells: ['字段', '实际内容'],
              cellDetails: [
                { rowSpan: 1, colSpan: 1 },
                { rowSpan: 1, colSpan: 1 },
              ],
            },
          ],
        },
      ],
    };
    const task = await captures.create(input);
    await pipeline.tick();
    assert.equal(pipeline.get(task.id).phase, 'completed');
    assert.equal((await captures.create(input)).id, task.id);
    const current = store.readSnapshot(store.getSource(source.id).snapshotId);
    assert.deepEqual(
      current.blocks.map(block => block.text),
      ['前文', '页面原始数据', '后文']
    );
    assert.equal(current.source.coverage.complete, true);
    assert.equal(current.original.xml, '不可覆盖的原始记录');
    assert.equal(current.original.browserCaptures[0].parentSnapshotId, first.snapshotId);
    assert.equal(store.readSnapshot(first.snapshotId).blocks.length, 2);
    assert.equal(store.versions(source.id).length, 2);
    await assert.rejects(
      () =>
        captures.create({
          ...input,
          requestId: 'wrong-component',
          snapshotId: store.getSource(source.id).snapshotId,
          captures: [{ ...input.captures[0], componentId: 'invented' }],
        }),
      /已有的未读组件/
    );
    await assert.rejects(
      () => captures.create({ ...input, requestId: 'stale-source' }),
      /正在核对的文档版本/
    );
  } finally {
    await pipeline.close();
    store.close();
  }
});

test('a card read on a newer revision is verified with the freshly collected document and never attached to the older body', async () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-browser-revision-')));
  const registry = new SourceRegistry(store);
  let captures;
  const pipeline = new CollectionPipeline(store, {
    registry,
    automatic: false,
    executors: { manual: ({ item, signal }) => captures.collect(item, signal) },
  });
  try {
    const { source } = registry.register({ url: 'https://example.larkoffice.com/docx/Meetings' });
    const document = (revision, type = 'calendar_event') => ({
      source: { id: source.id, revision, coverage: { complete: false, unread: { [type]: 1 } } },
      blocks: [{ id: 'paragraph', text: '原文版本 ' + revision }],
      components: [{ id: 'card', type }],
      layout: { blockOrder: ['paragraph', 'card'] },
      original: { xml: '原始正文 ' + revision },
    });
    const saved = store.saveSource(source, document(7));
    let includeReference = false;
    let revision = 8,
      type = 'calendar_event';
    captures = new BrowserCaptures(store, {
      registry,
      pipeline,
      verifyOnline: async () => ({
        identity: source.identity,
        revision: 8,
        checkedAt: new Date().toISOString(),
      }),
      refreshDocument: async ({ item }) => {
        assert.equal(item.policy.executor, 'local');
        const normalized = document(revision, type);
        if (includeReference) {
          normalized.components.push({
            id: 'reference',
            type: 'synced_reference',
            resolved: 'true',
          });
          normalized.blocks.push({ id: 'ref-text', text: '引用片段正文' });
          normalized.layout.blockOrder.push('reference', 'ref-text');
        }
        return { identity: source.identity, normalized };
      },
    });
    const request = {
      sourceId: source.id,
      snapshotId: saved.snapshotId,
      revision: 8,
      captures: [
        {
          componentId: 'card',
          url: source.url,
          capturedAt: new Date().toISOString(),
          complete: true,
          blocks: [{ type: 'paragraph', text: '页面日程' }],
        },
      ],
    };
    await assert.rejects(
      () => captures.create({ ...request, revision: undefined, requestId: 'unbound' }),
      /修订号/
    );
    await assert.rejects(
      () => captures.create({ ...request, revision: 9, requestId: 'wrong-revision' }),
      /修订号/
    );
    for (const failure of ['changed', 'replaced']) {
      revision = failure === 'changed' ? 9 : 8;
      type = failure === 'replaced' ? 'iframe' : 'calendar_event';
      const task = await captures.create({ ...request, requestId: failure });
      await pipeline.tick();
      const result = pipeline.get(task.id).items[0];
      assert.equal(result.state, 'blocked');
      assert.match(result.error, failure === 'changed' ? /原文已变化/ : /同一处待补/);
      assert.equal(store.getSource(source.id).snapshotId, saved.snapshotId);
    }
    type = 'calendar_event';
    const task = await captures.create({ ...request, requestId: 'pinned-card' });
    await pipeline.tick();
    const result = pipeline.get(task.id).items[0];
    assert.equal(result.readback.status, 'passed');
    const current = store.readSnapshot(result.snapshotId);
    assert.equal(current.source.revision, 8);
    assert.equal(current.source.coverage.completeWithinScope, true);
    assert.equal(current.original.xml, '原始正文 8');
    assert.deepEqual(
      current.blocks.map(row => row.text),
      ['原文版本 8', '页面日程']
    );
    assert.equal(store.readSnapshot(saved.snapshotId).original.xml, '原始正文 7');
    // A newly authorized sync block may be missing alongside a visible card on the same revision.
    const incomplete = document(8);
    incomplete.components.push({ id: 'reference', type: 'synced_reference' });
    incomplete.source.coverage.unread.synced_reference = 1;
    const base = store.saveSource(source, incomplete, { forceSnapshot: true });
    includeReference = true;
    const combined = await captures.create({
      ...request,
      snapshotId: base.snapshotId,
      requestId: 'same-revision-fresh-body',
    });
    await pipeline.tick();
    const combinedResult = pipeline.get(combined.id).items[0];
    assert.equal(combinedResult.readback.status, 'passed');
    assert.deepEqual(
      store.readSnapshot(combinedResult.snapshotId).blocks.map(r => r.text),
      ['原文版本 8', '页面日程', '引用片段正文']
    );
  } finally {
    await pipeline.close();
    store.close();
  }
});
