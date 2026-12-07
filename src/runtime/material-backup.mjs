import { backup, DatabaseSync } from 'node:sqlite';
import {
  mkdirSync,
  linkSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  statSync,
  rmSync,
} from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { hashFile } from '../materials/sync/collection-assets.mjs';
import { AppError } from '../shared/storage-utils.mjs';
import { pruneBackups } from './backup-retention.mjs';

const copyImmutable = (from, to) => {
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
};
export async function createMaterialBackup(
  store,
  { copyDatabase = backup, prune = true, retention } = {}
) {
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8),
    root = join(store.root, 'backups', id);
  let manifest;
  let versions;
  let files;
  try {
    mkdirSync(join(root, 'runtime'), { recursive: true, mode: 0o700 });
    const database = join(root, 'runtime/data.sqlite');
    await copyDatabase(store.db, database);
    const frozen = new DatabaseSync(pathToFileURL(database).href + '?mode=ro&immutable=1', {
      readOnly: true,
    });
    versions = frozen.prepare('SELECT DISTINCT snapshot_id FROM source_versions').all();
    const required = new Set();
    try {
      for (const row of versions) {
        const path = join(store.rawRoot, row.snapshot_id + '.json'),
          snapshot = JSON.parse(readFileSync(path, 'utf8'));
        required.add(path);
        for (const item of [
          ...(snapshot.blocks || []),
          ...(snapshot.media || []),
          ...(snapshot.attachments || []),
        ])
          if (item.asset) required.add(join(store.rawRoot, 'assets', item.asset));
      }
    } finally {
      frozen.close();
    }
    const paths = [database];
    for (const path of required) {
      const target = join(root, 'raw', relative(store.rawRoot, path));
      copyImmutable(path, target);
      paths.push(target);
    }
    files = paths.map(path => ({
      path: relative(root, path),
      bytes: statSync(path).size,
      sha256: hashFile(path),
    }));
    manifest = {
      id,
      format: 'luli-materials-v1',
      createdAt: new Date().toISOString(),
      versions: versions.length,
      files,
    };
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest), {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  if (prune) {
    pruneBackups(join(store.root, 'backups'), {
      ...(typeof retention === 'object' ? retention : {}),
      protectedIds: [id, ...(retention?.protectedIds || [])],
    });
  }
  return { id, createdAt: manifest.createdAt, versions: versions.length, files: files.length };
}
export { pruneBackups };
export function materialBackups(store) {
  const root = join(store.root, 'backups');
  return existsSync(root)
    ? readdirSync(root)
        .filter(id => existsSync(join(root, id, 'manifest.json')))
        .sort()
        .reverse()
        .map(id => {
          const { files, ...value } = JSON.parse(
            readFileSync(join(root, id, 'manifest.json'), 'utf8')
          );
          return { ...value, files: files.length };
        })
    : [];
}
export function restoreMaterialBackup(source, destination, { copyFiles } = {}) {
  const root = resolve(source),
    target = resolve(destination);
  if (existsSync(target) || target.startsWith(root + '/'))
    throw new AppError('恢复目标必须是尚不存在的独立目录');
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'luli-materials-v1' || !Array.isArray(manifest.files))
    throw new AppError('资料备份格式无效');
  for (const file of manifest.files) {
    const path = resolve(root, file.path);
    if (
      !path.startsWith(root + '/') ||
      !/^runtime\/data\.sqlite$|^raw\/[a-f0-9]{64}\.json$|^raw\/assets\/[a-f0-9]{64}\.[a-z0-9]+$/.test(
        file.path
      ) ||
      hashFile(path) !== file.sha256
    )
      throw new AppError('资料备份校验失败，未恢复');
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (copyFiles)
    copyFiles(
      root,
      target,
      manifest.files.map(file => file.path)
    );
  else
    for (const file of manifest.files) {
      const path = join(target, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      copyFileSync(join(root, file.path), path);
    }
  writeFileSync(
    join(target, 'runtime', 'restore-review.json'),
    JSON.stringify({
      backupId: manifest.id,
      restoredAt: new Date().toISOString(),
      reason: '恢复后先核对原任务与调度归属，再恢复自动采集',
    }),
    { flag: 'wx', mode: 0o600 }
  );
  return { id: manifest.id, versions: manifest.versions, files: manifest.files.length };
}
