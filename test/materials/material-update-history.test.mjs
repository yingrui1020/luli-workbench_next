import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { recordChange } from '../../src/materials/store/catalog-state.mjs';

test('检查在线修订可逐次回看，内容未变不新增版本，早期记录保留已知结果', () => {
  const store = new DataStore(mkdtempSync(join(tmpdir(), 'luli-update-history-')));
  try {
    const registry = new SourceRegistry(store),
      { source } = registry.register({
        url: 'https://example.larkoffice.com/docx/History',
        title: '测试文档',
      });
    store.saveSource(source, {
      source: { id: source.id, revision: 4, capturedAt: '2026-01-01T05:00:00Z' },
      blocks: [{ id: 'original', text: '保存的正文' }],
    });
    recordChange(store.db, 'source.checked', source.id, { revision: 3 });
    for (const revision of [4, 4, 5])
      registry.recordMetadata(source.id, {
        identity: source.identity,
        revision,
        checkedAt: new Date().toISOString(),
      });
    assert.deepEqual(
      registry.onlineChecks(source.id).map(v => [v.revision, v.syncState]),
      [
        [5, 'outdated'],
        [4, 'current'],
        [4, 'current'],
        [3, 'unknown'],
      ]
    );
    assert.equal(store.versions(source.id).length, 1);
  } finally {
    store.close();
  }
});
