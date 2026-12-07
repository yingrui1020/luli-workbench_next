import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { MaterialLibrary } from '../../src/materials/store/material-library.mjs';
import { MaterialCatalog } from '../../src/materials/catalog/material-catalog.mjs';
import { MaterialConsumer } from '../../src/materials/store/material-consumer.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

test('a consumer receives all chat windows with original citations even when the newest window is empty', () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-consumer-'))),
    registry = new SourceRegistry(store),
    people = new PeopleStore(store),
    library = new MaterialLibrary(store),
    catalog = new MaterialCatalog(store, { registry, people, library }),
    consumer = new MaterialConsumer(store, { registry, catalog, people });
  try {
    registry.setPolicy({
      kind: 'chat',
      version: 1,
      patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
    });
    const source = registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_group',
    }).source;
    const first = store.saveSource(
      { ...source, capturedAt: '2026-11-01T00:00:00Z' },
      {
        source,
        blocks: [
          {
            id: 'm1',
            messageId: 'm1',
            type: 'message',
            createdAt: '2026-10-30T00:00:00Z',
            text: '旧窗口第一条',
          },
        ],
      }
    );
    const second = store.saveSource(
      { ...source, capturedAt: '2026-11-02T00:00:00Z' },
      {
        source,
        blocks: [
          {
            id: 'm2',
            messageId: 'm2',
            type: 'message',
            createdAt: '2026-11-01T00:00:00Z',
            text: '另一窗口第二条',
          },
        ],
      }
    );
    store.saveSource({ ...source, capturedAt: '2026-11-12T00:00:00Z' }, { source, blocks: [] });
    const pending = registry.register({
      url: 'https://example.larkoffice.com/docx/Pending',
      role: 'pending',
    }).source;
    store.saveSource(pending, { source: pending, blocks: [{ id: 'one', text: '归属尚不明确' }] });
    const manifest = consumer.freeze({ requestId: 'initial' });
    assert.equal(manifest.sources.length, 1);
    assert.equal(manifest.versions.length, 2);
    assert.equal(
      manifest.versions.reduce((n, v) => n + v.blockIds.length, 0),
      2
    );
    for (const version of manifest.versions) {
      const raw = consumer.snapshot({
        manifestId: manifest.id,
        sourceId: source.id,
        snapshotId: version.snapshotId,
      });
      assert.equal(sha(raw.raw), version.snapshotId);
      assert.ok([first.snapshotId, second.snapshotId].includes(version.snapshotId));
    }
    assert.throws(
      () => consumer.freeze({ requestId: 'pending', sourceIds: [pending.id] }),
      /未允许使用/
    );
    assert.throws(
      () =>
        consumer.snapshot({
          manifestId: manifest.id,
          sourceId: pending.id,
          snapshotId: store.getSource(pending.id).snapshotId,
        }),
      /不在本次/
    );
    store.saveSource(
      { ...source, capturedAt: '2026-11-12T01:00:00Z' },
      {
        source,
        blocks: [
          {
            id: 'm3',
            messageId: 'm3',
            type: 'message',
            createdAt: '2026-11-02T00:00:00Z',
            text: '后续新内容',
          },
        ],
      }
    );
    assert.deepEqual(consumer.freeze({ requestId: 'initial' }), manifest);
    assert.equal(
      consumer.freeze({ requestId: 'next' }).versions.reduce((n, v) => n + v.blockIds.length, 0),
      3
    );
  } finally {
    store.close();
  }
});
