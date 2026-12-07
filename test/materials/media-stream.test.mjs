import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, openSync, ftruncateSync, closeSync, renameSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { attachAssetRoot, hashFile } from '../../src/materials/sync/collection-assets.mjs';

test('large recordings are verified from staged files and support bounded playback ranges', async () => {
  const staging = mkdtempSync(join(tmpdir(), 'luli-media-staging-')),
    temporary = join(staging, 'temporary');
  const fd = openSync(temporary, 'wx');
  ftruncateSync(fd, 81 * 1024 * 1024);
  closeSync(fd);
  const asset = hashFile(temporary) + '.mp4';
  renameSync(temporary, join(staging, asset));
  const service = await startDataService({
    root: mkdtempSync(join(tmpdir(), 'luli-large-media-')),
    codeRoot: process.cwd(),
    automatic: false,
    collectionExecutors: {
      local: async ({ item }) =>
        attachAssetRoot(
          {
            identity: item.source.identity,
            normalized: {
              source: {
                id: item.sourceId,
                coverage: { complete: true, parts: { recording: 'acquired' } },
              },
              blocks: [],
              media: [{ id: 'recording', type: 'recording', asset, mime: 'video/mp4' }],
            },
            assets: [{ name: asset, staged: true }],
          },
          staging
        ),
    },
  });
  const address = 'http://127.0.0.1:' + service.port,
    client = new DataClient({ url: address, root: service.store.root });
  try {
    const imported = await client.request('/v1/source/import', {
      requestId: 'large-media',
      items: [
        {
          url: 'https://example.larkoffice.com/minutes/One',
          overrides: { parts: ['recording'] },
        },
      ],
    });
    await service.pipeline.tick();
    const task = service.pipeline.get(imported.taskId);
    assert.equal(task.phase, 'completed');
    assert.equal(existsSync(staging), false);
    const source = service.store.getSource(imported.sourceIds[0]),
      query = new URLSearchParams({ id: source.id, snapshotId: source.snapshotId, asset });
    const partial = await fetch(address + '/materials/api/material/asset?' + query, {
      headers: { Range: 'bytes=1024-2047' },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-type'), 'video/mp4');
    assert.equal(partial.headers.get('content-length'), '1024');
    assert.equal(partial.headers.get('content-range'), `bytes 1024-2047/${81 * 1024 * 1024}`);
    assert.equal((await partial.arrayBuffer()).byteLength, 1024);
    const suffix = await fetch(address + '/materials/api/material/asset?' + query, {
      headers: { Range: 'bytes=-100' },
    });
    assert.equal(suffix.status, 206);
    assert.equal((await suffix.arrayBuffer()).byteLength, 100);
    const invalid = await fetch(address + '/materials/api/material/asset?' + query, {
      headers: { Range: 'bytes=900000000-' },
    });
    assert.equal(invalid.status, 416);
    const wrong = await fetch(
      address +
        '/materials/api/material/asset?' +
        new URLSearchParams({ id: 'other', snapshotId: source.snapshotId, asset })
    );
    assert.equal(wrong.status, 404);
  } finally {
    await service.close();
  }
});
