import { backup, DatabaseSync } from 'node:sqlite';
import {
  mkdirSync,
  cpSync,
  readdirSync,
  statSync,
  readFileSync,
  writeFileSync,
  existsSync,
  linkSync,
  rmSync,
} from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AppError, sha } from '../workbench/knowledge/store.mjs';
import { hashFile } from '../materials/sync/collection-assets.mjs';
import { pruneBackups } from './backup-retention.mjs';
const IMMUTABLE_CACHE_FILE = /^(?:raw\/[a-f0-9]{64}\.json|assets\/[a-f0-9]{64}\.[a-z0-9]+)$/;
function walk(root) {
  return readdirSync(root, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(root, e.name)) : [join(root, e.name)]
  );
}
function linkImmutable(from, to) {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const path of walk(from)) {
    const dest = join(to, relative(from, path));
    mkdirSync(resolve(dest, '..'), { recursive: true, mode: 0o700 });
    try {
      linkSync(path, dest);
    } catch {
      cpSync(path, dest);
    }
  }
}
function copyMaterialCache(from, to) {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  if (!existsSync(from)) return;
  for (const path of walk(from)) {
    const rel = relative(from, path).replaceAll('\\', '/');
    if (rel.endsWith('.pending')) continue;
    const dest = join(to, rel);
    mkdirSync(resolve(dest, '..'), { recursive: true, mode: 0o700 });
    if (IMMUTABLE_CACHE_FILE.test(rel)) {
      try {
        linkSync(path, dest);
        continue;
      } catch {
        // Cross-device fallback to a regular copy.
      }
    }
    cpSync(path, dest);
  }
}
export async function createBackup(
  store,
  { copyDirectory, copyDatabase = backup, prune = true, retention } = {}
) {
  const id = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8),
    root = join(store.root, 'backups', id),
    copyTree = copyDirectory || ((from, to) => cpSync(from, to, { recursive: true }));
  let manifest;
  let files;
  let publication;
  try {
    mkdirSync(join(root, 'runtime'), { recursive: true, mode: 0o700 });
    // Freeze the database first. Git objects and raw captures are immutable and never pruned.
    const database = join(root, 'runtime', 'runtime.sqlite');
    await copyDatabase(store.db, database);
    // Ontology references are frozen first; the later data snapshot contains every
    // referenced immutable version even if collection advances during the backup.
    if (store.data.remote) {
      // The ontology backs up only its own immutable HTTP cache, never the shared writer's database.
      if (copyDirectory) copyDirectory(store.data.root, join(root, 'material-cache'));
      else copyMaterialCache(store.data.root, join(root, 'material-cache'));
    } else {
      mkdirSync(join(root, 'materials', 'runtime'), { recursive: true, mode: 0o700 });
      await backup(store.data.db, join(root, 'materials', 'runtime', 'data.sqlite'));
      linkImmutable(store.rawRoot, join(root, 'materials', 'raw'));
    }
    copyTree(store.repo, join(root, 'knowledge', 'repository.git'));
    const db = new DatabaseSync(pathToFileURL(database).href + '?mode=ro&immutable=1', {
      readOnly: true,
    });
    try {
      publication = db
        .prepare('SELECT generation,commit_id AS commitId,index_id AS indexId FROM publication')
        .get();
    } finally {
      db.close();
    }
    files = walk(root).map(path => ({
      path: relative(root, path),
      bytes: statSync(path).size,
      sha256: hashFile(path),
    }));
    manifest = {
      id,
      formatVersion: store.data.remote ? 3 : 2,
      createdAt: new Date().toISOString(),
      publication,
      ...(store.data.remote
        ? {
            materials: {
              transport: 'http',
              manifestId: store.data.state.manifest?.id,
              cursor: store.data.state.manifest?.cursor,
              scope: store.data.state.manifest?.scope,
            },
          }
        : {}),
      files,
    };
    writeFileSync(join(root, 'manifest.json'), JSON.stringify(manifest), {
      mode: 0o600,
      flag: 'wx',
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
  return { id, createdAt: manifest.createdAt, publication, files: files.length };
}
export { pruneBackups };
export function listBackups(store) {
  const root = join(store.root, 'backups');
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter(id => existsSync(join(root, id, 'manifest.json')))
    .sort()
    .reverse()
    .map(id => {
      const { files, ...meta } = JSON.parse(readFileSync(join(root, id, 'manifest.json')));
      return { ...meta, files: files.length };
    });
}
export function restoreBackup(source, destination, { copyFiles } = {}) {
  const from = resolve(source),
    target = resolve(destination);
  if (existsSync(target) || target.startsWith(from + '/'))
    throw new AppError('恢复目标必须是尚不存在的独立目录');
  const manifest = JSON.parse(readFileSync(join(from, 'manifest.json')));
  for (const file of manifest.files) {
    const p = resolve(from, file.path);
    if (!p.startsWith(from + '/') || hashFile(p) !== file.sha256)
      throw new AppError('备份校验失败，未执行恢复');
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  if (copyFiles)
    copyFiles(
      from,
      target,
      manifest.files.map(file => file.path)
    );
  else {
    for (const name of ['runtime', 'raw', 'knowledge', 'materials', 'material-cache'])
      if (existsSync(join(from, name)))
        cpSync(join(from, name), join(target, name), { recursive: true });
  }
  writeFileSync(
    join(target, 'runtime', 'restore-review.json'),
    JSON.stringify({ backupId: manifest.id, automatic: false, at: new Date().toISOString() }),
    { mode: 0o600, flag: 'wx' }
  );
  return manifest.publication;
}
