import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../src/workbench/knowledge/store.mjs';
import {
  createBackup,
  restoreBackup,
  listBackups,
  pruneBackups,
} from '../../src/runtime/backup.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';
test('online backup freezes database and restores Git knowledge plus source citations into an independent directory', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'luli-backup-test-')),
    store = new Store(join(parent, 'data'));
  store.publish([{ id: 'ops', kind: 'ontology', name: '运营', body: '' }]);
  const source = { id: 's', ontologyId: 'ops', title: '原文' };
  store.saveSource(source, { source, blocks: [{ id: 'b', text: '原始资料' }] });
  const saved = await createBackup(store);
  assert.equal(listBackups(store)[0].id, saved.id);
  store.mutate({
    action: 'upsert',
    operationId: 'later',
    expectedGeneration: 1,
    record: { id: 'ops', kind: 'ontology', name: '后来修改', body: '' },
  });
  restoreBackup(join(store.root, 'backups', saved.id), join(parent, 'restored'));
  const restored = new Store(join(parent, 'restored'));
  assert.equal(restored.snapshot.records[0].name, '运营');
  assert.equal(
    readFileSync(join(restored.root, 'knowledge', 'current', 'ops.md'), 'utf8'),
    restored.git(['show', restored.publication().commitId + ':ops.md'])
  );
  assert.equal(
    restored.readSnapshot(restored.getSource('s').snapshotId).blocks[0].text,
    '原始资料'
  );
  assert.throws(() => restoreBackup(join(store.root, 'backups', saved.id), store.root), /尚不存在/);
  restored.close();
  store.close();
});

test('remote material-cache backup hard-links immutable files, copies mutable state, skips pending files, and cleans failed attempts', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'luli-backup-cache-')),
    store = new Store(join(parent, 'data'));
  try {
    store.publish([{ id: 'ops', kind: 'ontology', name: '运营', body: '' }]);
    const cacheRoot = join(store.root, 'material-cache');
    mkdirSync(join(cacheRoot, 'raw'), { recursive: true });
    mkdirSync(join(cacheRoot, 'assets'), { recursive: true });
    const rawBody = JSON.stringify({ blocks: [{ id: 'b1', text: '缓存原文' }] }),
      rawName = sha(rawBody) + '.json',
      assetBody = Buffer.from('fake-image-bytes'),
      assetName = sha(assetBody) + '.png';
    const liveRaw = join(cacheRoot, 'raw', rawName),
      liveAsset = join(cacheRoot, 'assets', assetName),
      liveCatalog = join(cacheRoot, 'catalog.json'),
      livePending = join(cacheRoot, 'catalog.json.tmp.pending');
    writeFileSync(liveRaw, rawBody);
    writeFileSync(liveAsset, assetBody);
    writeFileSync(
      liveCatalog,
      JSON.stringify({ schemaVersion: 1, manifest: { id: 'm1', cursor: 5 } })
    );
    writeFileSync(livePending, 'partial');
    const remoteStore = {
      root: store.root,
      db: store.db,
      repo: store.repo,
      data: {
        remote: true,
        root: cacheRoot,
        state: { manifest: { id: 'm1', cursor: 5, scope: null } },
      },
    };
    const saved = await createBackup(remoteStore);
    const backupCache = join(store.root, 'backups', saved.id, 'material-cache');
    assert.equal(statSync(join(backupCache, 'raw', rawName)).ino, statSync(liveRaw).ino);
    assert.equal(statSync(join(backupCache, 'assets', assetName)).ino, statSync(liveAsset).ino);
    assert.notEqual(statSync(join(backupCache, 'catalog.json')).ino, statSync(liveCatalog).ino);
    assert.equal(existsSync(join(backupCache, 'catalog.json.tmp.pending')), false);

    // Unlinking from live cache leaves the backup's hard link intact for restore.
    unlinkSync(liveRaw);
    unlinkSync(liveAsset);
    const restoredDir = join(parent, 'restored');
    restoreBackup(join(store.root, 'backups', saved.id), restoredDir);
    assert.equal(
      readFileSync(join(restoredDir, 'material-cache', 'raw', rawName), 'utf8'),
      rawBody
    );
    assert.deepEqual(
      readFileSync(join(restoredDir, 'material-cache', 'assets', assetName)),
      assetBody
    );

    // A failed backup removes its partial directory rather than leaving garbage behind.
    await assert.rejects(
      () =>
        createBackup(remoteStore, {
          copyDatabase: async () => {
            throw new Error('simulated failure');
          },
        }),
      /simulated failure/
    );
    assert.deepEqual(readdirSync(join(store.root, 'backups')), [saved.id]);
  } finally {
    store.close();
  }
});

test('backup retention keeps recent 3, daily last up to 7 Beijing days, protected IDs, and sweeps stale incomplete dirs', () => {
  const backupsRoot = mkdtempSync(join(tmpdir(), 'luli-backup-prune-'));
  const createComplete = (id, createdAt) => {
    const dir = join(backupsRoot, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ id, createdAt, files: [] }));
  };
  const now = Date.parse('2026-12-10T10:00:00.000Z');
  // Day 10 (5 backups -> keep latest 3)
  createComplete('d10-1', '2026-12-10T01:00:00.000Z');
  createComplete('d10-2', '2026-12-10T02:00:00.000Z');
  createComplete('d10-3', '2026-12-10T03:00:00.000Z');
  createComplete('d10-4', '2026-12-10T04:00:00.000Z');
  createComplete('d10-5', '2026-12-10T05:00:00.000Z');
  // Days 9..4 (2 backups each -> keep latest of each day for 6 more days = 7 distinct days total)
  for (let day = 9; day >= 4; day--) {
    const dd = String(day).padStart(2, '0');
    createComplete(`d${dd}-a`, `2026-12-${dd}T02:00:00.000Z`);
    createComplete(`d${dd}-b`, `2026-12-${dd}T12:00:00.000Z`);
  }
  // Day 3 (outside 7-day window -> removed unless protected)
  createComplete('d03-old', '2026-12-03T12:00:00.000Z');
  createComplete('d01-protected', '2026-12-01T12:00:00.000Z');
  writeFileSync(join(backupsRoot, '.protected.json'), JSON.stringify({ ids: ['d01-protected'] }));

  // Stale incomplete dir (>1h) and fresh incomplete dir (<1h)
  const stale = join(backupsRoot, 'incomplete-stale');
  const fresh = join(backupsRoot, 'incomplete-fresh');
  mkdirSync(stale);
  mkdirSync(fresh);
  const oldTime = new Date(now - 2 * 60 * 60 * 1000);
  const recentTime = new Date(now - 5 * 60 * 1000);
  utimesSync(stale, oldTime, oldTime);
  utimesSync(fresh, recentTime, recentTime);

  const result = pruneBackups(backupsRoot, { now });
  assert.deepEqual(result.kept, [
    'd10-5',
    'd10-4',
    'd10-3',
    'd09-b',
    'd08-b',
    'd07-b',
    'd06-b',
    'd05-b',
    'd04-b',
    'd01-protected',
  ]);
  assert.ok(result.removed.includes('d10-1'));
  assert.ok(result.removed.includes('d10-2'));
  assert.ok(result.removed.includes('d03-old'));
  assert.deepEqual(result.removedIncomplete, ['incomplete-stale']);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  assert.equal(existsSync(join(backupsRoot, 'd01-protected')), true);
});

test('createBackup yields to the event loop while copying and hashing files', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'luli-backup-async-')),
    store = new Store(join(parent, 'data'));
  try {
    store.publish([{ id: 'ops', kind: 'ontology', name: '运营', body: '' }]);
    const cacheRoot = join(store.root, 'material-cache');
    mkdirSync(join(cacheRoot, 'raw'), { recursive: true });
    for (let i = 0; i < 40; i++) {
      const body = JSON.stringify({ blocks: [{ id: `b${i}`, text: `材料-${i}` }] });
      writeFileSync(join(cacheRoot, 'raw', sha(body) + '.json'), body);
    }
    const remoteStore = {
      root: store.root,
      db: store.db,
      repo: store.repo,
      data: {
        remote: true,
        root: cacheRoot,
        state: { manifest: { id: 'm-async', cursor: 1, scope: null } },
      },
    };
    let timerTicks = 0;
    const timer = setInterval(() => {
      timerTicks++;
    }, 1);
    try {
      const saved = await createBackup(remoteStore);
      assert.ok(saved.files >= 40);
      assert.ok(timerTicks >= 1, 'expected event loop timers to fire during createBackup');
    } finally {
      clearInterval(timer);
    }
  } finally {
    store.close();
  }
});
