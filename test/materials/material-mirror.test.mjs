import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDataService, DataClient } from '../../src/materials/store/data-service.mjs';
import { MaterialMirror } from '../../src/workbench/knowledge/material-mirror.mjs';

test('consumer cache uses HTTP, preserves all chat-window citations and reads while the data service is offline', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-mirror-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  let closed = false;
  try {
    service.registry.setPolicy({
      kind: 'chat',
      version: 1,
      patch: { range: { from: '2026-10-29T00:00:00+08:00', to: '2026-11-12T00:00:00+08:00' } },
    });
    const source = service.registry.register({
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_windows',
    }).source;
    const first = service.store.saveSource(
      { ...source, capturedAt: '2026-11-01T00:00:00Z' },
      {
        source,
        blocks: [
          {
            id: 'm1',
            messageId: 'm1',
            type: 'message',
            createdAt: '2026-10-30T00:00:00Z',
            text: '第一个窗口的原文',
          },
        ],
      }
    );
    service.store.saveSource(
      { ...source, capturedAt: '2026-11-02T00:00:00Z' },
      {
        source,
        blocks: [
          {
            id: 'm2',
            messageId: 'm2',
            type: 'message',
            createdAt: '2026-11-01T00:00:00Z',
            text: '第二个窗口的原文',
          },
        ],
      }
    );
    const empty = service.store.saveSource(
      { ...source, capturedAt: '2026-11-12T00:00:00Z' },
      { source, blocks: [] }
    );
    const pending = service.registry.register({
      url: 'https://example.larkoffice.com/docx/Pending',
      role: 'pending',
    }).source;
    service.store.saveSource(pending, {
      source: pending,
      blocks: [{ id: 'not-approved', text: '尚未确认归属' }],
    });
    const client = new DataClient({
        url: 'http://127.0.0.1:' + service.port,
        root: service.store.root,
      }),
      mirror = new MaterialMirror(join(root, 'ontology'), client);
    const manifest = await mirror.refresh({ requestId: 'read-only-contract' });
    assert.equal(manifest.sources.length, 1);
    assert.equal(mirror.getSource(source.id).snapshotId, empty.snapshotId);
    assert.equal(mirror.readSnapshot(empty.snapshotId).blocks.length, 0);
    assert.equal(mirror.selectedVersions(source.id).length, 2);
    assert.equal(mirror.readSnapshot(first.snapshotId).blocks[0].text, '第一个窗口的原文');
    assert.equal(mirror.getSource(pending.id), null);
    assert.equal(mirror.db, undefined);
    assert.equal(existsSync(join(mirror.root, 'runtime', 'data.sqlite')), false);
    assert.throws(() => mirror.saveSource({}), /不能写入/);
    const stateId = mirror.state.manifest.id;
    const bad = new MaterialMirror(join(root, 'invalid'), {
      request: async path => (path === '/v1/consumer/manifest' ? manifest : { raw: '篡改的原文' }),
    });
    await assert.rejects(() => bad.refresh({ requestId: 'tampered' }), /字节校验失败/);
    assert.equal(bad.state.manifest, null);
    await service.close();
    closed = true;
    const restarted = new MaterialMirror(join(root, 'ontology'), client);
    assert.equal(restarted.state.manifest.id, stateId);
    assert.equal(restarted.readSnapshot(first.snapshotId).blocks[0].text, '第一个窗口的原文');
    const legacyState = JSON.parse(readFileSync(restarted.stateFile, 'utf8'));
    delete legacyState.manifest.readPolicies;
    writeFileSync(restarted.stateFile, JSON.stringify(legacyState));
    const unverified = new MaterialMirror(join(root, 'ontology'), client);
    assert.equal(
      unverified.canReadEvidence({
        sourceId: source.id,
        snapshotId: first.snapshotId,
        blockId: 'm1',
      }),
      false
    );
    assert.throws(() => unverified.readableSnapshot(source.id, first.snapshotId), /刷新资料连接/);
  } finally {
    if (!closed) await service.close();
  }
});

test('canReadEvidence uses lightweight citationIndex without pinning full snapshots or re-reading disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'luli-mirror-index-')),
    service = await startDataService({
      root: join(root, 'shared'),
      codeRoot: process.cwd(),
      automatic: false,
    });
  try {
    const source = service.registry.register({
      url: 'https://example.larkoffice.com/docx/IndexDoc',
    }).source;
    const saved = service.store.saveSource(source, {
      source,
      blocks: [{ id: 'b1', text: '测试原文块' }],
    });
    const client = new DataClient({
      url: 'http://127.0.0.1:' + service.port,
      root: service.store.root,
    });
    const mirror = new MaterialMirror(join(root, 'ontology'), client);
    await mirror.refresh({ requestId: 'index-test' });
    let readCalls = 0;
    const origRead = mirror.readSnapshot.bind(mirror);
    mirror.readSnapshot = id => {
      readCalls++;
      return origRead(id);
    };
    const ev = { sourceId: source.id, snapshotId: saved.snapshotId, blockId: 'b1' };
    assert.equal(mirror.permitsCitation(ev), true);
    assert.equal(mirror.citationIndex.size, 1);
    assert.equal(mirror.citationScopes.size, 0);
    assert.equal(readCalls, 1);
    // Repeated citation checks must hit citationIndex with zero snapshot reads.
    assert.equal(mirror.permitsCitation(ev), true);
    assert.equal(mirror.permitsCitation({ ...ev, blockId: 'missing' }), false);
    assert.equal(readCalls, 1);
    // readableSnapshot still returns the full projected snapshot and caches it separately.
    const snap = mirror.readableSnapshot(source.id, saved.snapshotId);
    assert.equal(snap.blocks[0].id, 'b1');
    assert.equal(mirror.citationScopes.size, 1);
  } finally {
    await service.close();
  }
});
