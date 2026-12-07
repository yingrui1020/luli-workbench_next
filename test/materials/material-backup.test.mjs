import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DataStore } from '../../src/materials/store/data-store.mjs';
import { PeopleStore } from '../../src/people/people-store.mjs';
import { SourceRegistry } from '../../src/materials/store/source-registry.mjs';
import { CollectionPipeline } from '../../src/materials/sync/collection-pipeline.mjs';
import {
  createMaterialBackup,
  materialBackups,
  restoreMaterialBackup,
} from '../../src/runtime/material-backup.mjs';
import { sha } from '../../src/shared/storage-utils.mjs';

test('an independent backup preserves shared identities, confirmed recordings, tasks and frozen citations', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'luli-catalog-backup-')),
    store = new DataStore(join(parent, 'active')),
    registry = new SourceRegistry(store),
    people = new PeopleStore(store);
  const pipeline = new CollectionPipeline(store, { registry, people, automatic: false });
  try {
    const { source } = registry.register({ url: 'https://example.larkoffice.com/minutes/meeting' }),
      audio = Buffer.from('isolated test recording'),
      asset = sha(audio) + '.wav';
    writeFileSync(join(store.rawRoot, 'assets', asset), audio);
    const saved = store.saveSource(source, {
      source: { ...source, coverage: { complete: true } },
      blocks: [{ id: 'turn', type: 'transcript', speakerId: 'speaker', text: '已保存原文' }],
      media: [{ id: 'audio', asset, durationMs: 15000 }],
    });
    const person = people.command({
        action: 'create',
        operationId: 'person',
        name: '隔离验收人员',
      }),
      sample = people.command(
        {
          action: 'registerSample',
          operationId: 'sample',
          personId: person.id,
          sourceId: source.id,
          snapshotId: saved.snapshotId,
          asset,
          startMs: 0,
          endMs: 10000,
          listened: true,
          reason: '隔离测试确认',
        },
        { actor: 'human' }
      );
    const task = pipeline.create({ requestId: 'frozen-task', sourceIds: [source.id] }),
      backup = await createMaterialBackup(store);
    people.command(
      {
        action: 'update',
        operationId: 'later-name',
        id: person.id,
        version: person.version,
        name: '备份后的新名称',
      },
      { actor: 'human' }
    );
    const restoredRoot = join(parent, 'restored');
    restoreMaterialBackup(join(store.root, 'backups', backup.id), restoredRoot);
    const restored = new DataStore(restoredRoot);
    try {
      const directory = new PeopleStore(restored),
        registry = new SourceRegistry(restored),
        tasks = new CollectionPipeline(restored, { registry, people: directory, automatic: false });
      assert.equal(directory.resolve(person.id).name, '隔离验收人员');
      assert.equal(directory.samples(person.id)[0].id, sample.id);
      assert.equal(tasks.get(task.id).requestId, 'frozen-task');
      assert.equal(restored.readSnapshot(saved.snapshotId).blocks[0].text, '已保存原文');
      assert.deepEqual(readFileSync(join(restored.rawRoot, 'assets', asset)), audio);
      assert.ok(
        JSON.parse(readFileSync(join(restoredRoot, 'runtime', 'restore-review.json'))).backupId
      );
      await tasks.close();
    } finally {
      restored.close();
    }
    assert.throws(
      () => restoreMaterialBackup(join(store.root, 'backups', backup.id), store.root),
      /尚不存在/
    );
  } finally {
    await pipeline.close();
    store.close();
  }
});

test('material backup cleans failed partial directories and auto-prunes old backups while keeping protected IDs', async () => {
  const parent = mkdtempSync(join(tmpdir(), 'luli-catalog-prune-')),
    store = new DataStore(join(parent, 'active'));
  try {
    await assert.rejects(
      () =>
        createMaterialBackup(store, {
          copyDatabase: async () => {
            throw new Error('disk full');
          },
        }),
      /disk full/
    );
    assert.deepEqual(readdirSync(join(store.root, 'backups')), []);

    const backupsDir = join(store.root, 'backups');
    for (const [id, createdAt] of [
      ['2026-11-01T01-00-00-000Z-keep0001', '2026-11-01T01:00:00.000Z'],
      ['2026-11-02T01-00-00-000Z-drop0001', '2026-11-02T01:00:00.000Z'],
      ['2026-12-04T01-00-00-000Z-same0001', '2026-12-04T01:00:00.000Z'],
      ['2026-12-04T02-00-00-000Z-same0002', '2026-12-04T02:00:00.000Z'],
    ]) {
      mkdirSync(join(backupsDir, id), { recursive: true });
      writeFileSync(
        join(backupsDir, id, 'manifest.json'),
        JSON.stringify({ id, createdAt, files: [] })
      );
    }
    writeFileSync(
      join(backupsDir, '.protected.json'),
      JSON.stringify({ ids: ['2026-11-01T01-00-00-000Z-keep0001'] })
    );
    const created = await createMaterialBackup(store, {
      retention: { keepRecent: 2, keepDaily: 1 },
    });
    const remaining = materialBackups(store).map(item => item.id);
    assert.ok(remaining.includes(created.id));
    assert.ok(remaining.includes('2026-11-01T01-00-00-000Z-keep0001'));
    assert.equal(existsSync(join(backupsDir, '2026-11-02T01-00-00-000Z-drop0001')), false);
  } finally {
    store.close();
  }
});
